//! Self-funding on Ethereum and Base: what the relayer turns into ETH, and the calls that do it.
//!
//! The executor pays gas and earns fees in tokens, which it keeps until it runs low on ETH. Then
//! the tokens it holds are swapped to ETH on Uniswap V3 in one transaction, and a hot reserve key
//! tops it up if that was not enough. Everything here is pure: the runtime reads balances, prices
//! and quotes, asks `plan` and `batch` what to do, and sends the steps one at a time.
//!
//! A token is left out of a batch when the pool quotes noticeably less than the Chainlink feeds
//! say it is worth: a manipulated or drained pool, or a stale feed, never moves funds at a bad price.

mod gas_wallet;
pub(crate) use gas_wallet::{BASE_USDC, GasWallet, code_hashes};

use alloy::{
    consensus::{SignableTransaction, TxEip1559},
    eips::Encodable2718,
    primitives::{Address, B256, Bytes, TxKind, U256, keccak256},
    signers::{SignerSync, local::Secp256k1Signer},
    sol,
    sol_types::SolCall,
};
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, str::FromStr};

use super::quote::muldiv;
use crate::config::{ConfigurationFailure, Feed, uint};

sol! {
    struct ExactInputParams { bytes path; address recipient; uint256 amountIn; uint256 amountOutMinimum; }
    /// SwapRouter02. The original SwapRouter's `exactInput` also takes a deadline.
    function exactInput(ExactInputParams params) payable returns (uint256 amountOut);
    function unwrapWETH9(uint256 amountMinimum, address recipient) payable;
    /// SwapRouter02: moves `value` of `token` from the caller to the router.
    function pull(address token, uint256 value) payable;
    function multicall(uint256 deadline, bytes[] data) payable returns (bytes[] results);
    /// QuoterV2. Not a view: it reverts internally to measure the swap, so it is only `eth_call`ed.
    function quoteExactInput(bytes path, uint256 amountIn) returns (uint256 amountOut, uint160[] sqrtPriceX96AfterList, uint32[] initializedTicksCrossedList, uint256 gasEstimate);
    function withdraw(uint256 wad);
    function transfer(address to, uint256 amount) returns (bool);
    function balanceOf(address owner) view returns (uint256);
    function allowance(address owner, address spender) view returns (uint256);
    function approve(address spender, uint256 amount) returns (bool);
    event Withdrawal(address indexed src, uint256 wad);
}

/// SwapRouter02's `Constants.ADDRESS_THIS`: the router keeps the swap's WETH until it unwraps it.
pub const ADDRESS_THIS: Address = Address::with_last_byte(2);
/// Gas the plan expects a batch to use, to know whether the executor can pay for it. The engine
/// still estimates the transaction itself.
pub(crate) const APPROVE_GAS: u64 = 60_000;
const BATCH_GAS: u64 = 60_000;
const SWAP_GAS: u64 = 100_000;
const HOP_GAS: u64 = 90_000;
const PULL_GAS: u64 = 40_000;
pub const TRANSFER_GAS: u64 = 21_000;
/// Legs one token is swapped in within a batch, at most.
const MAX_LEGS: usize = 4;
/// Seconds a batch stays valid once sent.
pub const SWAP_DEADLINE_SECONDS: u64 = 600;
/// `keccak256` of SwapRouter02's runtime code on Ethereum. It holds the executor's unlimited
/// approvals, so the treasury approves nothing at a router with other code.
pub const SWAP_ROUTER02_CODE_HASH: B256 =
    alloy::primitives::b256!("6ec798e80f3a19de650826338677604e54d6664f44a33b53a20b22b1939f402e");
const MAINNET_ROUTER: &str = "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45";
const MAINNET_QUOTER: &str = "0x61fFE014bA17989E743c5F6cB21bF9697530B21e";

const ETH: u128 = 1_000_000_000_000_000_000;
const MAINNET_WETH: &str = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
pub(crate) const ETHEREUM_USDC: Address =
    alloy::primitives::address!("0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48");

/// The `treasury` section of the service configuration. Every field has a mainnet default, so
/// `"treasury": {}` enables it with the reviewed routes and limits.
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct Policy {
    /// Set only for the supervisor's automatic policy. Operator-selected treasuries
    /// keep their explicit wei bands and token inventory behavior.
    #[serde(skip)]
    pub(crate) gas_wallet: Option<GasWallet>,
    /// Uniswap `SwapRouter02`.
    pub router: Address,
    /// Uniswap `QuoterV2`.
    pub quoter: Address,
    pub weth: Address,
    /// Tokens converted to ETH, each with its Chainlink valuation and its route to WETH.
    pub tokens: BTreeMap<Address, Token>,
    /// Below `floorWei` the executor converts its tokens, then is topped up from the reserve to
    /// `targetWei` if it is still low. Above it, tokens accumulate.
    pub executor: Band,
    /// Below `floorWei` the solver's filler is topped up from the executor to `targetWei`.
    pub filler: Band,
    /// A filler's token is swept to the executor only when worth at least this.
    pub min_swap_usd: u64,
    /// A batch is sent only when everything in it is worth more than this.
    pub min_batch_usd: u64,
    /// One leg of a batch swaps at most this value; a larger balance takes several legs.
    pub max_swap_usd: u64,
    /// Each leg must return at least its quote less this.
    pub max_slippage_bps: u64,
    /// A token quoted this far below its Chainlink value is left out of the batch.
    pub max_oracle_deviation_bps: u64,
    /// No batch is sent while twice the base fee plus the tip is above this, unless the executor is
    /// below half its floor.
    pub max_fee_per_gas_wei: String,
    /// The executor's conversions stop once today's spending reaches this share of `dailyBudgetWei`.
    pub max_budget_share_bps: u64,
    /// Claim the private fee notes the executor earns with `seal fees claim`, when it is low.
    pub claim_fee_notes: bool,
    /// A position's notes are claimed once they are worth this much.
    pub min_claim_usd: u64,
    /// Claims run at most this often.
    pub claim_interval_hours: u64,
    /// The pool's deployment block, where a fee-note sync starts. Required to claim fee notes.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pool_from_block: Option<u64>,
    /// Seconds between passes when there is nothing to do.
    pub poll_seconds: u64,
    /// The operator's cold wallet, whose key no relayer host holds. With it, earnings never pile
    /// up in hot keys: while the executor is above its floor, the tokens it earned are sent here
    /// once each is worth `minSwapUsd`, and its ETH above `coldAboveWei` down to `executor.targetWei`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cold: Option<Address>,
    /// The executor balance above which ETH goes to `cold`. Defaults to twice the executor's
    /// target.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cold_above_wei: Option<String>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Band {
    pub floor_wei: String,
    pub target_wei: String,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Token {
    pub symbol: String,
    pub decimals: u8,
    /// Chainlink feeds multiplied in order give the token's USD price, as in `assets`.
    pub usd: Vec<Feed>,
    /// Pools from this token to WETH: each hop names its fee tier and the token it reaches.
    pub path: Vec<Hop>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Hop {
    pub fee: u32,
    pub token: Address,
}

fn address(text: &str) -> Address {
    Address::from_str(text).expect("constant address")
}
fn feed(text: &str, max_age_seconds: u64) -> Feed {
    Feed {
        address: address(text),
        decimals: 8,
        max_age_seconds,
    }
}
fn band(floor: u128, target: u128) -> Band {
    Band {
        floor_wei: floor.to_string(),
        target_wei: target.to_string(),
    }
}

impl Default for Policy {
    fn default() -> Self {
        let weth = address(MAINNET_WETH);
        let to_weth = |fee| vec![Hop { fee, token: weth }];
        let token = |symbol: &str, decimals, usd, path| Token {
            symbol: symbol.into(),
            decimals,
            usd,
            path,
        };
        // Feeds and freshness from config/relay-oracles.ethereum.json; pools from the Ethereum
        // deployment profile.
        let tokens = BTreeMap::from([
            (
                ETHEREUM_USDC,
                token(
                    "USDC",
                    6,
                    vec![feed("0x8fFfFfd4AfB6115b954Bd326cbe7B4BA576818f6", 91_080)],
                    to_weth(500),
                ),
            ),
            (
                address("0xdAC17F958D2ee523a2206206994597C13D831ec7"),
                token(
                    "USDT",
                    6,
                    vec![feed("0x3E7d1eAB13ad0104d2750B8863b489D65364e32D", 95_040)],
                    to_weth(500),
                ),
            ),
            (
                address("0x6B175474E89094C44Da98b954EedeAC495271d0F"),
                token(
                    "DAI",
                    18,
                    vec![feed("0xAed0c38402a5d19df6E4c03F4E2DceD6e29c1ee9", 3_960)],
                    vec![
                        Hop {
                            fee: 100,
                            token: ETHEREUM_USDC,
                        },
                        Hop {
                            fee: 500,
                            token: weth,
                        },
                    ],
                ),
            ),
            (
                address("0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599"),
                token(
                    "WBTC",
                    8,
                    vec![
                        feed("0xfdFD9C85aD200c506Cf9e21F1FD8dd01932FBB23", 95_040),
                        feed("0xF4030086522a5bEEa4988F8cA5B36dbC97BeE88c", 3_960),
                    ],
                    to_weth(3000),
                ),
            ),
            (
                address("0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0"),
                token(
                    "wstETH",
                    18,
                    vec![feed("0x164b276057258d81941e97B0a900D4C7B358bCe0", 95_040)],
                    to_weth(100),
                ),
            ),
        ]);
        Self {
            gas_wallet: None,
            router: address(MAINNET_ROUTER),
            quoter: address(MAINNET_QUOTER),
            weth,
            tokens,
            executor: band(15 * ETH / 100, 40 * ETH / 100),
            filler: band(2 * ETH / 100, 6 * ETH / 100),
            min_swap_usd: 20,
            min_batch_usd: 15,
            max_swap_usd: 50_000,
            max_slippage_bps: 50,
            max_oracle_deviation_bps: 150,
            max_fee_per_gas_wei: "15000000000".into(),
            max_budget_share_bps: 5000,
            claim_fee_notes: false,
            min_claim_usd: 100,
            claim_interval_hours: 24,
            pool_from_block: None,
            poll_seconds: 600,
            cold: None,
            cold_above_wei: None,
        }
    }
}

macro_rules! check {
    ($condition:expr, $message:literal $(,)?) => {
        ensure!($condition, ConfigurationFailure($message));
    };
}

impl Band {
    pub fn floor(&self) -> Result<U256> {
        uint(&self.floor_wei)
    }
    pub fn target(&self) -> Result<U256> {
        uint(&self.target_wei)
    }
}

impl Policy {
    /// The executor balance above which ETH is sent to the cold wallet.
    pub fn cold_above(&self) -> Result<U256> {
        match &self.cold_above_wei {
            Some(wei) => uint(wei),
            None => Ok(self.executor.target()?.saturating_mul(U256::from(2))),
        }
    }
    /// Checked by `Config::validate`. Sepolia keeps its own funding.
    pub fn validate(&self, chain_id: u64, executor: Address, service_max_fee: U256) -> Result<()> {
        check!(
            [1, 8453, 31337, 31338, 31339].contains(&chain_id),
            "The treasury requires Ethereum, Base or a supported local fork"
        );
        check!(
            !self.router.is_zero()
                && !self.quoter.is_zero()
                && !self.weth.is_zero()
                && self.router != self.quoter
                && self.router != self.weth
                && self.quoter != self.weth
                && ![self.router, self.quoter, self.weth].contains(&executor),
            "Invalid treasury router, quoter or WETH"
        );
        if matches!(chain_id, 1 | 8453) {
            let expected = Self::for_chain(chain_id);
            check!(
                self.weth == expected.weth,
                "The treasury must unwrap canonical WETH"
            );
            check!(
                self.router == expected.router && self.quoter == expected.quoter,
                "The treasury approves and quotes only through Uniswap's SwapRouter02 and QuoterV2"
            );
        }
        check!(
            !self.tokens.is_empty() && self.tokens.len() <= 32,
            "Invalid treasury token list"
        );
        for (token, entry) in &self.tokens {
            check!(
                !token.is_zero()
                    && *token != self.weth
                    && entry.decimals <= 36
                    && !entry.symbol.is_empty()
                    && entry.symbol.len() <= 16
                    && (1..=3).contains(&entry.usd.len())
                    && entry.usd.iter().all(|feed| !feed.address.is_zero()
                        && feed.decimals <= 18
                        && (1..=604_800).contains(&feed.max_age_seconds)),
                "Invalid treasury token or price feed"
            );
            check!(
                (1..=3).contains(&entry.path.len())
                    && entry
                        .path
                        .iter()
                        .all(|hop| [100, 500, 3000, 10000].contains(&hop.fee))
                    && entry.path.last().is_some_and(|hop| hop.token == self.weth)
                    && entry.path.iter().all(|hop| hop.token != *token)
                    && entry.path[..entry.path.len() - 1]
                        .iter()
                        .all(|hop| hop.token != self.weth && !hop.token.is_zero()),
                "Invalid treasury swap path: it must end at WETH through known fee tiers"
            );
        }
        if let Some(cold) = self.cold {
            check!(
                !cold.is_zero()
                    && cold != executor
                    && ![self.router, self.quoter, self.weth].contains(&cold)
                    && !self.tokens.contains_key(&cold),
                "Invalid treasury cold wallet: it must be the operator's own address, never the executor or a contract the treasury calls"
            );
        }
        check!(
            self.cold_above()
                .is_ok_and(|above| above > self.executor.target().unwrap_or_default()),
            "treasury.coldAboveWei must be above executor.targetWei"
        );
        for band in [&self.executor, &self.filler] {
            check!(
                !band.floor()?.is_zero()
                    && band.floor()? < band.target()?
                    && band.target()? <= U256::from(100 * ETH),
                "Invalid treasury funding band"
            );
        }
        check!(
            (1..=self.max_swap_usd).contains(&self.min_swap_usd)
                && (1..=self.max_swap_usd).contains(&self.min_batch_usd)
                && self.max_swap_usd <= 10_000_000,
            "Invalid treasury swap size"
        );
        check!(
            (1..=1000).contains(&self.max_slippage_bps)
                && (1..=1000).contains(&self.max_oracle_deviation_bps),
            "Invalid treasury slippage or oracle deviation"
        );
        let cap = uint(&self.max_fee_per_gas_wei)?;
        check!(
            !cap.is_zero() && cap <= service_max_fee,
            "The treasury gas price limit must be positive and within maxFeePerGasWei"
        );
        check!(
            (1..=10_000).contains(&self.max_budget_share_bps),
            "Invalid treasury budget share"
        );
        check!(
            self.min_claim_usd >= 1 && (1..=720).contains(&self.claim_interval_hours),
            "Invalid fee-note claim policy"
        );
        check!(
            !self.claim_fee_notes || self.pool_from_block.is_some(),
            "Claiming fee notes needs the pool's deployment block in treasury.poolFromBlock"
        );
        check!(
            (5..=86_400).contains(&self.poll_seconds),
            "Invalid treasury poll interval"
        );
        Ok(())
    }

    /// Every token a pass reads: those it swaps, and WETH, which it unwraps.
    pub fn watched(&self) -> Vec<Address> {
        self.tokens.keys().copied().chain([self.weth]).collect()
    }
}

/// The only key that signs the reserve's transactions, and the only place they are built: a plain
/// ETH transfer to the configured executor. No other destination can be expressed.
pub struct Reserve {
    signer: Secp256k1Signer,
    executor: Address,
    chain_id: u64,
}

impl Reserve {
    pub fn new(key: &str, chain_id: u64, executor: Address, others: &[Address]) -> Result<Self> {
        let signer = Secp256k1Signer::from_str(key)?;
        ensure!(
            signer.address() != executor && !others.contains(&signer.address()),
            ConfigurationFailure(
                "SEAL_RESERVE_PRIVATE_KEY must differ from the executor and filler keys."
            )
        );
        Ok(Self {
            signer,
            executor,
            chain_id,
        })
    }

    pub fn address(&self) -> Address {
        self.signer.address()
    }

    /// A signed transfer of `value` wei to the executor, and its hash.
    pub fn fund_executor(
        &self,
        nonce: u64,
        value: U256,
        max_fee: u128,
        priority: u128,
    ) -> Result<(B256, Bytes)> {
        let tx = TxEip1559 {
            chain_id: self.chain_id,
            nonce,
            gas_limit: TRANSFER_GAS,
            max_fee_per_gas: max_fee,
            max_priority_fee_per_gas: priority.min(max_fee),
            to: TxKind::Call(self.executor),
            value,
            input: Bytes::new(),
            ..Default::default()
        };
        let signature = self.signer.sign_hash_sync(&tx.signature_hash())?;
        let raw = tx.into_signed(signature).encoded_2718();
        Ok((keccak256(&raw), raw.into()))
    }
}

/// USD, scaled by 1e18, of `amount` base units at `price` (USD per whole token, scaled by 1e18).
pub fn usd(amount: U256, decimals: u8, price: U256) -> Result<U256> {
    muldiv(
        amount,
        price,
        U256::from(10).pow(U256::from(decimals)),
        false,
    )
}

/// Wei the Chainlink feeds say `amount` base units are worth.
pub fn oracle_wei(amount: U256, decimals: u8, price: U256, eth_usd: U256) -> Result<U256> {
    muldiv(
        usd(amount, decimals, price)?,
        U256::from(ETH),
        eth_usd,
        false,
    )
}

/// Whole dollars, scaled by 1e18.
fn dollars(value: u64) -> U256 {
    U256::from(value) * U256::from(ETH)
}

/// The least a swap may return: the quote less the slippage allowance. `None` when the quote is
/// more than the allowed deviation below what the oracles say the input is worth.
pub fn min_out(quote: U256, oracle: U256, policy: &Policy) -> Result<Option<U256>> {
    let bps = U256::from(10_000);
    let floor = muldiv(
        oracle,
        bps - U256::from(policy.max_oracle_deviation_bps),
        bps,
        true,
    )?;
    if quote < floor || quote.is_zero() {
        return Ok(None);
    }
    Ok(Some(muldiv(
        quote,
        bps - U256::from(policy.max_slippage_bps),
        bps,
        false,
    )?))
}

/// The legs a balance is swapped in, within one batch: pieces of at most `maxSwapUsd`, at most
/// `MAX_LEGS` of them. What is left over waits for the next batch.
pub fn legs(balance: U256, decimals: u8, price: U256, policy: &Policy) -> Result<Vec<U256>> {
    let most = muldiv(
        dollars(policy.max_swap_usd),
        U256::from(10).pow(U256::from(decimals)),
        price,
        false,
    )?;
    let mut left = balance;
    let mut legs = Vec::new();
    while !left.is_zero() && legs.len() < MAX_LEGS && !most.is_zero() {
        let leg = left.min(most);
        legs.push(leg);
        left -= leg;
    }
    Ok(legs)
}

/// Uniswap V3's packed path: token, fee, token, fee, ..., WETH.
pub fn path(token: Address, hops: &[Hop]) -> Bytes {
    let mut bytes = token.to_vec();
    for hop in hops {
        bytes.extend_from_slice(&hop.fee.to_be_bytes()[1..]);
        bytes.extend_from_slice(hop.token.as_slice());
    }
    bytes.into()
}

pub fn quote_call(token: Address, hops: &[Hop], amount: U256) -> Bytes {
    quoteExactInputCall {
        path: path(token, hops),
        amountIn: amount,
    }
    .abi_encode()
    .into()
}

pub fn approve(spender: Address, amount: U256) -> Bytes {
    approveCall { spender, amount }.abi_encode().into()
}

/// What a pass read for one token the executor or the filler holds.
#[derive(Clone, Default)]
pub struct Holding {
    pub token: Address,
    /// The executor's balance.
    pub balance: U256,
    /// How much of what the executor holds it earned: all a gas wallet's allowance may cover.
    pub earned: U256,
    /// The executor's allowance to the router.
    pub allowance: U256,
    /// The filler's balance.
    pub filler: U256,
    /// USD per whole token, scaled by 1e18, when its feeds answered.
    pub price: Option<U256>,
    /// What the quoter returns for the first one, two, ... of the balance's `legs`, together.
    pub quotes: Vec<U256>,
}

/// Balances and prices at the start of a pass, or of a batch.
pub struct Snapshot {
    pub executor: U256,
    pub reserve: Option<U256>,
    pub filler: Option<U256>,
    pub eth_usd: U256,
    /// Twice the base fee plus the tip.
    pub max_fee: U256,
    pub holdings: Vec<Holding>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Step {
    /// Reserve to executor, before the batch, when the executor cannot pay for it.
    TopUpExecutor { amount: U256 },
    /// Executor to filler, through the relayer's engine.
    FundFiller,
    /// Filler to executor, signed by the filler between fills.
    Sweep { token: Address, amount: U256 },
    /// Claim the fee notes worth `minClaimUsd`.
    ClaimFeeNotes,
    /// Read the executor's tokens again and send one batch that turns them into ETH.
    Convert,
    /// Reserve to executor, if the executor is still below its floor.
    TopUpIfLow,
    /// Executor to the operator's cold wallet: `amount` of `token`, or of ETH when `None`.
    ColdSweep {
        token: Option<Address>,
        amount: U256,
    },
}

#[derive(Default)]
pub struct Plan {
    pub steps: Vec<Step>,
    /// Tokens left as they are this pass, and why. The zero address stands for every token.
    pub skipped: Vec<(Address, &'static str)>,
}

/// Gas a batch of `legs` is charged, with `approvals` before it.
fn batch_gas(policy: &Policy, legs: &[(Address, usize)], pull: bool, approvals: usize) -> u64 {
    let swaps: u64 = legs
        .iter()
        .map(|(token, count)| {
            let hops = policy.tokens.get(token).map_or(1, |entry| entry.path.len()) as u64;
            (SWAP_GAS + HOP_GAS * hops) * *count as u64
        })
        .sum();
    BATCH_GAS + swaps + if pull { PULL_GAS } else { 0 } + APPROVE_GAS * approvals as u64
}

/// What the executor must hold to send a batch: the engine caps a sponsored call's fee at three
/// times the current one.
fn batch_cost(snapshot: &Snapshot, policy: &Policy) -> U256 {
    let legs: Vec<(Address, usize)> = snapshot
        .holdings
        .iter()
        .filter(|holding| !holding.balance.is_zero() && policy.tokens.contains_key(&holding.token))
        .map(|holding| (holding.token, 1))
        .collect();
    let pull = snapshot
        .holdings
        .iter()
        .any(|holding| holding.token == policy.weth && !holding.balance.is_zero());
    let gas = batch_gas(policy, &legs, pull, legs.len() + usize::from(pull));
    U256::from(gas)
        .saturating_mul(snapshot.max_fee)
        .saturating_mul(U256::from(3))
}

/// A pass. Above its floor the executor converts nothing; its tokens accumulate. Below it, the
/// filler's earnings are swept to it, fee notes are claimed, and one batch converts what it holds;
/// the reserve tops it up first if it cannot pay for the batch, and after if it is still low.
pub fn plan(snapshot: &Snapshot, policy: &Policy) -> Result<Plan> {
    let mut plan = Plan::default();
    let floor = policy.floor(snapshot.eth_usd)?;
    if policy.gas_wallet.is_some() {
        if snapshot.max_fee > uint(&policy.max_fee_per_gas_wei)? {
            plan.skipped.push((Address::ZERO, "gas_price"));
        } else if snapshot.executor < policy.refill_floor(snapshot)? {
            // Keep the reserve for proving and withdrawing fee notes. A gas wallet
            // never sweeps the solver's inventory or another account's tokens.
            if policy.claim_fee_notes {
                plan.steps.push(Step::ClaimFeeNotes);
            }
            plan.steps.push(Step::Convert);
        } else if let Some(held) = snapshot.filler {
            let (low, target) = policy.filler_band(snapshot.eth_usd)?;
            if held < low && snapshot.executor - floor >= target - held {
                plan.steps.push(Step::FundFiller);
            }
        }
        return Ok(plan);
    }
    if snapshot.executor >= floor {
        if snapshot
            .filler
            .is_some_and(|filler| filler < policy.filler.floor().unwrap_or_default())
        {
            plan.steps.push(Step::FundFiller);
        }
        if policy.cold.is_some() {
            cold_sweeps(snapshot, policy, &mut plan)?;
        }
        return Ok(plan);
    }
    // Expensive gas waits, unless the executor is down to half its floor.
    let critical = snapshot.executor < floor / U256::from(2);
    if snapshot.max_fee > uint(&policy.max_fee_per_gas_wei)? && !critical {
        plan.skipped.push((Address::ZERO, "gas_price"));
        plan.steps.push(Step::TopUpIfLow);
        return Ok(plan);
    }
    if let Some(reserve) = snapshot.reserve
        && snapshot.executor < batch_cost(snapshot, policy)
    {
        let amount = top_up(snapshot.executor, reserve, snapshot.max_fee, policy)?;
        if let Some(amount) = amount.filter(|amount| !amount.is_zero()) {
            plan.steps.push(Step::TopUpExecutor { amount });
        }
    }
    let minimum = dollars(policy.min_swap_usd);
    for holding in &snapshot.holdings {
        if holding.filler.is_zero() {
            continue;
        }
        let (decimals, price) = if holding.token == policy.weth {
            (18, Some(snapshot.eth_usd))
        } else {
            match policy.tokens.get(&holding.token) {
                Some(entry) => (entry.decimals, holding.price),
                None => continue,
            }
        };
        if let Some(price) = price
            && usd(holding.filler, decimals, price)? >= minimum
        {
            plan.steps.push(Step::Sweep {
                token: holding.token,
                amount: holding.filler,
            });
        }
    }
    if policy.claim_fee_notes {
        plan.steps.push(Step::ClaimFeeNotes);
    }
    plan.steps.push(Step::Convert);
    plan.steps.push(Step::TopUpIfLow);
    Ok(plan)
}

/// A healthy executor's earnings, bound for the cold wallet: each token it holds once worth
/// `minSwapUsd`, then its ETH above `coldAboveWei`, down to its target. Gas waits like a batch.
fn cold_sweeps(snapshot: &Snapshot, policy: &Policy, plan: &mut Plan) -> Result<()> {
    if snapshot.max_fee > uint(&policy.max_fee_per_gas_wei)? {
        plan.skipped.push((Address::ZERO, "gas_price"));
        return Ok(());
    }
    let minimum = dollars(policy.min_swap_usd);
    for holding in &snapshot.holdings {
        if holding.balance.is_zero() {
            continue;
        }
        let (decimals, price) = if holding.token == policy.weth {
            (18, Some(snapshot.eth_usd))
        } else {
            match policy.tokens.get(&holding.token) {
                Some(entry) => (entry.decimals, holding.price),
                None => continue,
            }
        };
        match price {
            Some(price) if usd(holding.balance, decimals, price)? >= minimum => {
                plan.steps.push(Step::ColdSweep {
                    token: Some(holding.token),
                    amount: holding.balance,
                });
            }
            Some(_) => {}
            None => plan.skipped.push((holding.token, "price_unavailable")),
        }
    }
    let target = policy.executor.target()?;
    if snapshot.executor > policy.cold_above()? {
        plan.steps.push(Step::ColdSweep {
            token: None,
            amount: snapshot.executor - target,
        });
    }
    Ok(())
}

/// What the reserve sends an executor below its floor: up to the target, as far as the reserve can
/// pay. `None` above the floor; zero when the reserve is empty.
pub fn top_up(
    executor: U256,
    reserve: U256,
    max_fee: U256,
    policy: &Policy,
) -> Result<Option<U256>> {
    if executor >= policy.executor.floor()? {
        return Ok(None);
    }
    let gas = U256::from(TRANSFER_GAS).saturating_mul(max_fee);
    Ok(Some(
        (policy.executor.target()? - executor).min(reserve.saturating_sub(gas)),
    ))
}

/// One swap in a batch: `amount` of `token` along its path, returning at least `min_out` WETH.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Leg {
    pub token: Address,
    pub amount: U256,
    pub min_out: U256,
}

/// One transaction that turns the executor's tokens into ETH.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Batch {
    /// Set the exact amount for a gas wallet, unless an allowance left by an earlier attempt
    /// covers the swap and no more than the earned fees. An operator-selected inventory policy
    /// uses an unlimited allowance. Reset a nonzero allowance before replacing it.
    pub approvals: Vec<(Address, U256)>,
    pub legs: Vec<Leg>,
    /// WETH the executor holds, pulled into the router and unwrapped with the rest.
    pub pull: U256,
    /// What the router must unwrap to the executor: every leg's minimum and the pulled WETH.
    pub min_total: U256,
    /// What the Chainlink feeds say everything in the batch is worth, in wei.
    pub oracle_wei: U256,
    /// Tokens left out of the batch, and why. The zero address stands for the whole batch.
    pub skipped: Vec<(Address, &'static str)>,
}

impl Batch {
    pub fn is_empty(&self) -> bool {
        self.legs.is_empty() && self.pull.is_zero()
    }
}

/// The batch for what the executor holds now. Every token with a balance whose quote is within
/// `maxOracleDeviationBps` of its Chainlink value goes in, however small; a token whose quote is
/// not is left out and named. The batch is sent only when all of it is worth more than
/// `minBatchUsd`.
pub fn batch(snapshot: &Snapshot, policy: &Policy) -> Result<Batch> {
    let mut batch = Batch::default();
    let bps = U256::from(10_000);
    let slip = bps - U256::from(policy.max_slippage_bps);
    let mut value = U256::ZERO;
    let mut needs = Vec::new();
    for holding in &snapshot.holdings {
        if holding.balance.is_zero() {
            continue;
        }
        if holding.token == policy.weth {
            batch.pull = holding.balance;
            batch.oracle_wei += holding.balance;
            value += usd(holding.balance, 18, snapshot.eth_usd)?;
            needs.push((holding, holding.balance));
            continue;
        }
        let Some(entry) = policy.tokens.get(&holding.token) else {
            continue;
        };
        let Some(price) = holding.price else {
            batch.skipped.push((holding.token, "no_price"));
            continue;
        };
        let amounts = legs(holding.balance, entry.decimals, price, policy)?;
        if amounts.is_empty() || holding.quotes.len() != amounts.len() {
            batch.skipped.push((holding.token, "no_quote"));
            continue;
        }
        let total: U256 = amounts.iter().copied().sum();
        let oracle = oracle_wei(total, entry.decimals, price, snapshot.eth_usd)?;
        if min_out(*holding.quotes.last().unwrap(), oracle, policy)?.is_none() {
            batch.skipped.push((holding.token, "oracle_deviation"));
            continue;
        }
        // Each leg follows the one before it in the same pools, so it gets what the quote for
        // both together adds to the quote for the first.
        let mut before = U256::ZERO;
        for (amount, quoted) in amounts.iter().zip(&holding.quotes) {
            let quoted = (*quoted).max(before);
            batch.legs.push(Leg {
                token: holding.token,
                amount: *amount,
                min_out: muldiv(quoted - before, slip, bps, false)?,
            });
            before = quoted;
        }
        batch.oracle_wei += oracle;
        value += usd(total, entry.decimals, price)?;
        needs.push((holding, total));
    }
    for (holding, amount) in needs {
        let (token, allowance) = (holding.token, holding.allowance);
        let exact = policy.gas_wallet.is_some();
        if allowance < amount || (exact && allowance > amount.max(holding.earned)) {
            if !allowance.is_zero() {
                batch.approvals.push((token, U256::ZERO));
            }
            batch
                .approvals
                .push((token, if exact { amount } else { U256::MAX }));
        }
    }
    let minimum = dollars(policy.min_batch_usd);
    if !batch.is_empty() && (value < minimum || (value == minimum && policy.gas_wallet.is_none())) {
        let mut skipped = std::mem::take(&mut batch.skipped);
        skipped.push((Address::ZERO, "below_min_batch"));
        return Ok(Batch {
            skipped,
            ..Batch::default()
        });
    }
    batch.min_total = batch.legs.iter().map(|leg| leg.min_out).sum::<U256>() + batch.pull;
    Ok(batch)
}

/// SwapRouter02 calldata for a batch: one `multicall` that swaps every leg to WETH held by the
/// router, pulls the executor's own WETH, and unwraps all of it to the executor at once.
pub fn batch_call(policy: &Policy, batch: &Batch, executor: Address, deadline: u64) -> Bytes {
    let mut data: Vec<Bytes> = batch
        .legs
        .iter()
        .map(|leg| {
            exactInputCall {
                params: ExactInputParams {
                    path: path(leg.token, &policy.tokens[&leg.token].path),
                    recipient: ADDRESS_THIS,
                    amountIn: leg.amount,
                    amountOutMinimum: leg.min_out,
                },
            }
            .abi_encode()
            .into()
        })
        .collect();
    if !batch.pull.is_zero() {
        data.push(
            pullCall {
                token: policy.weth,
                value: batch.pull,
            }
            .abi_encode()
            .into(),
        );
    }
    data.push(
        unwrapWETH9Call {
            amountMinimum: batch.min_total,
            recipient: executor,
        }
        .abi_encode()
        .into(),
    );
    multicallCall {
        deadline: U256::from(deadline),
        data,
    }
    .abi_encode()
    .into()
}

/// Positions whose unclaimed fee notes are worth claiming, from their USD values (1e18 scale).
pub fn claimable(values: &[(U256, U256)], policy: &Policy) -> Vec<U256> {
    values
        .iter()
        .filter(|(_, value)| *value >= dollars(policy.min_claim_usd))
        .map(|(position, _)| *position)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloy::{
        consensus::{Transaction, TxEnvelope, transaction::SignerRecoverable},
        eips::Decodable2718,
        primitives::hex,
    };

    /// Destination, value, input, nonce, chain and signer of a signed transaction.
    fn consensus_decode(raw: &[u8]) -> (TxKind, U256, Bytes, u64, u64, Address) {
        let envelope = TxEnvelope::decode_2718(&mut &raw[..]).unwrap();
        let signer = envelope.recover_signer().unwrap();
        (
            envelope.kind(),
            envelope.value(),
            envelope.input().clone(),
            envelope.nonce(),
            envelope.chain_id().unwrap(),
            signer,
        )
    }

    const E18: u128 = 1_000_000_000_000_000_000;

    fn policy() -> Policy {
        Policy::default()
    }
    fn usdc() -> Address {
        ETHEREUM_USDC
    }
    fn usdt() -> Address {
        address("0xdAC17F958D2ee523a2206206994597C13D831ec7")
    }
    fn dai() -> Address {
        address("0x6B175474E89094C44Da98b954EedeAC495271d0F")
    }
    fn weth() -> Address {
        address(MAINNET_WETH)
    }
    fn wei(eth_hundredths: u128) -> U256 {
        U256::from(eth_hundredths * E18 / 100)
    }
    /// $2,000 per ETH, $1 per stablecoin. The executor is low: 0.05 ETH, below its 0.15 floor.
    fn snapshot(holdings: Vec<Holding>) -> Snapshot {
        Snapshot {
            executor: wei(5),
            reserve: Some(wei(500)),
            filler: Some(wei(10)),
            eth_usd: U256::from(2000 * E18),
            max_fee: U256::from(2_000_000_000u64),
            holdings,
        }
    }
    /// `dollars` of a six-decimal stablecoin, quoted exactly at its oracle value.
    fn stable(token: Address, dollars: u64) -> Holding {
        Holding {
            token,
            balance: U256::from(dollars) * U256::from(1_000_000u64),
            price: Some(U256::from(E18)),
            quotes: vec![U256::from(dollars as u128 * E18 / 2000)],
            ..Default::default()
        }
    }
    fn dai_holding(dollars: u64) -> Holding {
        Holding {
            token: dai(),
            balance: U256::from(dollars as u128 * E18),
            price: Some(U256::from(E18)),
            quotes: vec![U256::from(dollars as u128 * E18 / 2000)],
            ..Default::default()
        }
    }
    fn weth_holding(eth_hundredths: u128) -> Holding {
        Holding {
            token: weth(),
            balance: wei(eth_hundredths),
            ..Default::default()
        }
    }

    #[test]
    fn defaults_are_the_reviewed_mainnet_routes_and_limits() {
        let p = policy();
        p.validate(1, Address::with_last_byte(9), U256::from(50_000_000_000u64))
            .unwrap();
        assert_eq!(
            p.router,
            address("0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45")
        );
        assert_eq!(
            p.quoter,
            address("0x61fFE014bA17989E743c5F6cB21bF9697530B21e")
        );
        assert_eq!(p.tokens.len(), 5);
        let path_of_dai = &p.tokens[&dai()];
        assert_eq!(
            hex::encode(path(dai(), &path_of_dai.path)),
            format!(
                "6b175474e89094c44da98b954eedeac495271d0f000064{}0001f4{}",
                "a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
                "c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2"
            )
        );
        assert_eq!(p.executor.floor().unwrap(), U256::from(15 * E18 / 100));
        assert_eq!(p.filler.target().unwrap(), U256::from(6 * E18 / 100));
        assert_eq!(
            uint(&p.max_fee_per_gas_wei).unwrap(),
            U256::from(15_000_000_000u64)
        );
        assert_eq!((p.min_swap_usd, p.min_batch_usd), (20, 15));
        // `{}` is the whole default.
        let empty: Policy = serde_json::from_str("{}").unwrap();
        assert_eq!(
            serde_json::to_value(&empty).unwrap(),
            serde_json::to_value(&p).unwrap()
        );
    }

    #[test]
    fn mainnet_treasury_routes_are_refused_on_other_networks() {
        let executor = Address::with_last_byte(9);
        let cap = U256::from(50_000_000_000u64);
        for chain in [11155111, 8453, 10] {
            assert!(policy().validate(chain, executor, cap).is_err(), "{chain}");
        }
        for chain in [1, 31337, 31338, 31339] {
            policy().validate(chain, executor, cap).unwrap();
        }
        let refused = |change: &dyn Fn(&mut Policy)| {
            let mut p = policy();
            change(&mut p);
            p.validate(1, executor, cap).is_err()
        };
        assert!(refused(&|p| p.max_fee_per_gas_wei = "60000000000".into()));
        assert!(refused(&|p| p.max_fee_per_gas_wei = "0".into()));
        assert!(refused(
            &|p| p.executor.floor_wei = p.executor.target_wei.clone()
        ));
        assert!(refused(&|p| p.min_swap_usd = p.max_swap_usd + 1));
        assert!(refused(&|p| p.min_batch_usd = 0));
        assert!(refused(&|p| p.max_slippage_bps = 0));
        assert!(refused(&|p| p.claim_fee_notes = true));
        assert!(!refused(&|p| {
            p.claim_fee_notes = true;
            p.pool_from_block = Some(1);
        }));
        assert!(refused(&|p| p.router = executor));
        // The router holds unlimited approvals: on mainnet it must be SwapRouter02 itself.
        assert!(refused(&|p| p.router = Address::with_last_byte(0x68)));
        assert!(refused(&|p| p.quoter = Address::with_last_byte(0x61)));
        assert!(refused(&|p| p.weth = Address::with_last_byte(1)));
        // A path must end at WETH through a real fee tier and never loop back to its token.
        assert!(refused(
            &|p| p.tokens.get_mut(&usdc()).unwrap().path[0].fee = 400
        ));
        assert!(refused(&|p| {
            p.tokens.get_mut(&usdc()).unwrap().path[0].token = Address::with_last_byte(5)
        }));
        assert!(refused(&|p| {
            p.tokens.get_mut(&usdc()).unwrap().path.insert(
                0,
                Hop {
                    fee: 100,
                    token: usdc(),
                },
            )
        }));
        assert!(refused(&|p| p.tokens.get_mut(&usdc()).unwrap().usd.clear()));
        assert!(refused(&|p| {
            p.tokens.insert(weth(), p.tokens[&usdc()].clone());
        }));
        let unknown = serde_json::from_value::<Policy>(serde_json::json!({"operatorKey": "0x01"}));
        assert!(unknown.is_err());
    }

    #[test]
    fn the_reserve_only_ever_pays_the_executor() {
        let executor = Address::with_last_byte(0x77);
        let filler = Secp256k1Signer::random();
        let key = Secp256k1Signer::random();
        let encoded = format!("0x{}", hex::encode(key.to_bytes()));
        // The executor's or the filler's key cannot be the reserve.
        let executor_key = Secp256k1Signer::random();
        assert!(
            Reserve::new(
                &format!("0x{}", hex::encode(executor_key.to_bytes())),
                1,
                executor_key.address(),
                &[]
            )
            .is_err()
        );
        assert!(
            Reserve::new(
                &format!("0x{}", hex::encode(filler.to_bytes())),
                1,
                executor,
                &[filler.address()]
            )
            .is_err()
        );
        let reserve = Reserve::new(&encoded, 1, executor, &[filler.address()]).unwrap();
        assert_eq!(reserve.address(), key.address());
        let (hash, raw) = reserve
            .fund_executor(7, U256::from(123u64), 30_000_000_000, 1_000_000_000)
            .unwrap();
        assert_eq!(hash, keccak256(&raw));
        let decoded = consensus_decode(&raw);
        assert_eq!(decoded.0, TxKind::Call(executor));
        assert_eq!(decoded.1, U256::from(123u64));
        assert!(decoded.2.is_empty());
        assert_eq!(decoded.3, 7);
        assert_eq!(decoded.4, 1);
        assert_eq!(decoded.5, key.address());
    }

    #[test]
    fn min_out_refuses_a_quote_below_the_oracle_and_allows_slippage_otherwise() {
        let p = policy();
        let oracle = U256::from(1_000_000u64);
        // 1.5% below the oracle is the last accepted quote.
        assert_eq!(
            min_out(U256::from(985_000u64), oracle, &p).unwrap(),
            Some(U256::from(980_075u64))
        );
        assert_eq!(min_out(U256::from(984_999u64), oracle, &p).unwrap(), None);
        // A quote above the oracle keeps the 0.5% allowance below the quote.
        assert_eq!(
            min_out(U256::from(1_010_000u64), oracle, &p).unwrap(),
            Some(U256::from(1_004_950u64))
        );
        assert_eq!(min_out(U256::ZERO, U256::ZERO, &p).unwrap(), None);
    }

    #[test]
    fn nothing_is_converted_while_the_executor_is_above_its_floor() {
        let p = policy();
        let mut rich = snapshot(vec![stable(usdc(), 5_000), weth_holding(200)]);
        rich.executor = p.executor.floor().unwrap();
        rich.holdings[0].filler = U256::from(900_000_000u64);
        // Tokens accumulate; only the filler's own funding goes on.
        assert!(plan(&rich, &p).unwrap().steps.is_empty());
        rich.filler = Some(U256::ZERO);
        assert_eq!(plan(&rich, &p).unwrap().steps, vec![Step::FundFiller]);
        let mut claiming = p.clone();
        claiming.claim_fee_notes = true;
        claiming.pool_from_block = Some(1);
        assert_eq!(
            plan(&rich, &claiming).unwrap().steps,
            vec![Step::FundFiller]
        );
    }

    /// With a cold wallet, a healthy executor sends its token earnings and its ETH above twice its
    /// target there, keeping its target. Without one, or below the floor, nothing goes cold.
    #[test]
    fn a_healthy_executor_sends_its_earnings_to_the_cold_wallet() {
        let mut p = policy();
        let cold = Address::repeat_byte(0xC0);
        let mut rich = snapshot(vec![stable(usdc(), 5_000), weth_holding(200)]);
        rich.executor = p.executor.target().unwrap() * U256::from(3);
        assert!(plan(&rich, &p).unwrap().steps.is_empty());
        p.cold = Some(cold);
        let steps = plan(&rich, &p).unwrap().steps;
        let target = p.executor.target().unwrap();
        assert_eq!(
            steps.last(),
            Some(&Step::ColdSweep {
                token: None,
                amount: rich.executor - target,
            })
        );
        assert!(steps.contains(&Step::ColdSweep {
            token: Some(usdc()),
            amount: rich.holdings[0].balance,
        }));
        // Between the target and twice it, ETH stays: it is working capital.
        rich.executor = target + U256::from(1);
        assert!(
            plan(&rich, &p)
                .unwrap()
                .steps
                .iter()
                .all(|step| !matches!(step, Step::ColdSweep { token: None, .. }))
        );
        // Dust stays until it is worth a swap; expensive gas waits.
        rich.holdings[0].balance = U256::from(1);
        rich.holdings[1].balance = U256::ZERO;
        assert!(plan(&rich, &p).unwrap().steps.is_empty());
        rich.max_fee = U256::from(10).pow(U256::from(12));
        rich.executor = target * U256::from(3);
        assert!(plan(&rich, &p).unwrap().steps.is_empty());
        // The cold wallet is never a hot key or a contract the treasury calls.
        for bad in [Address::ZERO, p.router, p.weth, usdc()] {
            let mut wrong = p.clone();
            wrong.cold = Some(bad);
            assert!(
                wrong
                    .validate(1, Address::repeat_byte(0xEE), U256::MAX)
                    .is_err()
            );
        }
        let mut wrong = p.clone();
        wrong.cold_above_wei = Some(p.executor.target_wei.clone());
        assert!(
            wrong
                .validate(1, Address::repeat_byte(0xEE), U256::MAX)
                .is_err()
        );
    }

    #[test]
    fn a_low_executor_sweeps_claims_converts_then_tops_up_if_still_low() {
        let mut p = policy();
        p.claim_fee_notes = true;
        p.pool_from_block = Some(1);
        let mut held = stable(usdc(), 1_000);
        held.filler = U256::from(500_000_000u64);
        let dust = Holding {
            token: usdt(),
            filler: U256::from(19_000_000u64),
            price: Some(U256::from(E18)),
            ..Default::default()
        };
        let plan = plan(&snapshot(vec![held, dust]), &p).unwrap();
        assert_eq!(
            plan.steps,
            vec![
                Step::Sweep {
                    token: usdc(),
                    amount: U256::from(500_000_000u64)
                },
                Step::ClaimFeeNotes,
                Step::Convert,
                Step::TopUpIfLow,
            ]
        );
    }

    #[test]
    fn an_executor_that_cannot_pay_for_the_batch_is_topped_up_first() {
        let p = policy();
        let mut poor = snapshot(vec![stable(usdc(), 1_000), dai_holding(1_000)]);
        poor.executor = U256::from(100_000_000_000_000u64); // 0.0001 ETH
        let steps = plan(&poor, &p).unwrap().steps;
        assert_eq!(
            steps,
            vec![
                Step::TopUpExecutor {
                    amount: U256::from(399_900_000_000_000_000u128)
                },
                Step::Convert,
                Step::TopUpIfLow,
            ]
        );
    }

    #[test]
    fn expensive_gas_waits_unless_the_executor_is_critically_low() {
        let p = policy();
        let mut expensive = snapshot(vec![stable(usdc(), 1_000)]);
        expensive.max_fee = U256::from(16_000_000_000u64);
        expensive.executor = wei(10); // above half the floor
        let waiting = plan(&expensive, &p).unwrap();
        assert_eq!(waiting.steps, vec![Step::TopUpIfLow]);
        assert_eq!(waiting.skipped, vec![(Address::ZERO, "gas_price")]);
        expensive.executor = wei(7); // below half the floor
        let steps = plan(&expensive, &p).unwrap().steps;
        assert!(steps.contains(&Step::Convert));
    }

    #[test]
    fn one_multicall_swaps_every_token_pulls_weth_and_unwraps_once() {
        let p = policy();
        let executor = Address::with_last_byte(0x77);
        let holdings = vec![
            stable(usdc(), 1_000),
            stable(usdt(), 500),
            dai_holding(250),
            weth_holding(30),
        ];
        let batch = batch(&snapshot(holdings), &p).unwrap();
        assert!(batch.skipped.is_empty());
        assert_eq!(batch.legs.len(), 3);
        assert_eq!(batch.pull, wei(30));
        // $1,750 at $2,000 per ETH less 0.5%, and the WETH as it is.
        let swapped = U256::from(1_750 * E18 / 2000 * 9950 / 10000);
        assert_eq!(batch.min_total, swapped + wei(30));
        assert_eq!(batch.oracle_wei, U256::from(1_750 * E18 / 2000) + wei(30));
        let data = batch_call(&p, &batch, executor, 99);
        assert_eq!(multicallCall::SELECTOR, hex!("5ae401dc"));
        assert_eq!(exactInputCall::SELECTOR, hex!("b858183f"));
        assert_eq!(pullCall::SELECTOR, hex!("f2d5d56b"));
        assert_eq!(unwrapWETH9Call::SELECTOR, hex!("49404b7c"));
        assert_eq!(quoteExactInputCall::SELECTOR, hex!("cdca1753"));
        let call = multicallCall::abi_decode(&data).unwrap();
        assert_eq!(call.deadline, U256::from(99u64));
        assert_eq!(call.data.len(), 5);
        for (inner, leg) in call.data[..3].iter().zip(&batch.legs) {
            let exact = exactInputCall::abi_decode(inner).unwrap().params;
            assert_eq!(exact.recipient, ADDRESS_THIS);
            assert_eq!(exact.amountIn, leg.amount);
            assert_eq!(exact.amountOutMinimum, leg.min_out);
            assert_eq!(exact.path, path(leg.token, &p.tokens[&leg.token].path));
        }
        let pulled = pullCall::abi_decode(&call.data[3]).unwrap();
        assert_eq!((pulled.token, pulled.value), (weth(), wei(30)));
        let unwrap = unwrapWETH9Call::abi_decode(&call.data[4]).unwrap();
        assert_eq!(
            (unwrap.amountMinimum, unwrap.recipient),
            (batch.min_total, executor)
        );
    }

    #[test]
    fn a_token_off_its_oracle_price_is_left_out_and_the_rest_converted() {
        let p = policy();
        let mut cheap = stable(usdt(), 1_000);
        cheap.quotes = vec![U256::from(1_000 * E18 / 2000 * 98 / 100)];
        let batch = batch(&snapshot(vec![stable(usdc(), 1_000), cheap]), &p).unwrap();
        assert_eq!(batch.legs.len(), 1);
        assert_eq!(batch.legs[0].token, usdc());
        assert_eq!(batch.skipped, vec![(usdt(), "oracle_deviation")]);
    }

    #[test]
    fn small_balances_join_the_batch_but_it_needs_more_than_the_minimum_in_total() {
        let p = policy();
        // $5 and $10 together are $15: not more than the minimum.
        let small = batch(&snapshot(vec![stable(usdc(), 5), stable(usdt(), 10)]), &p).unwrap();
        assert!(small.is_empty());
        assert_eq!(small.skipped, vec![(Address::ZERO, "below_min_batch")]);
        // $5 and $11 are enough, and both go in.
        let enough = batch(&snapshot(vec![stable(usdc(), 5), stable(usdt(), 11)]), &p).unwrap();
        assert_eq!(enough.legs.len(), 2);
        assert!(enough.skipped.is_empty());
        // A token left out for its price does not count towards the minimum.
        let mut off = stable(usdt(), 11);
        off.quotes = vec![U256::ZERO];
        let short = batch(&snapshot(vec![stable(usdc(), 5), off]), &p).unwrap();
        assert!(short.is_empty());
        assert_eq!(
            short.skipped,
            vec![
                (usdt(), "oracle_deviation"),
                (Address::ZERO, "below_min_batch")
            ]
        );
    }

    #[test]
    fn each_token_is_approved_without_limit_once_and_never_again() {
        let p = policy();
        let first = batch(&snapshot(vec![stable(usdc(), 1_000), weth_holding(30)]), &p).unwrap();
        assert_eq!(
            first.approvals,
            vec![(usdc(), U256::MAX), (weth(), U256::MAX)]
        );
        // An unlimited allowance stays unlimited, or nearly: USDC counts it down by what the
        // router pulls. Either way the next batch approves nothing.
        let mut again = stable(usdc(), 400);
        again.allowance = U256::MAX - U256::from(1_000_000_000u64);
        let mut weth_again = weth_holding(10);
        weth_again.allowance = U256::MAX;
        let second = batch(&snapshot(vec![again, weth_again]), &p).unwrap();
        assert!(second.approvals.is_empty());
        assert_eq!(second.legs.len(), 1);
        // A smaller allowance left by someone else is cleared first, as USDT requires.
        let mut short = stable(usdt(), 1_000);
        short.allowance = U256::from(5u64);
        assert_eq!(
            batch(&snapshot(vec![short]), &p).unwrap().approvals,
            vec![(usdt(), U256::ZERO), (usdt(), U256::MAX)]
        );
    }

    #[test]
    fn a_large_balance_becomes_several_legs_of_one_batch() {
        let p = policy();
        // $120,000 of USDC in legs of $50,000, $50,000 and $20,000. Each leg gets what the quote
        // for it and those before adds; the pool gives a little less the more it is sold.
        let mut large = stable(usdc(), 120_000);
        let whole = |dollars: u128| U256::from(dollars * E18 / 2000);
        large.quotes = vec![whole(49_900), whole(99_700), whole(119_600)];
        assert_eq!(
            legs(large.balance, 6, U256::from(E18), &p).unwrap(),
            vec![
                U256::from(50_000_000_000u64),
                U256::from(50_000_000_000u64),
                U256::from(20_000_000_000u64)
            ]
        );
        let batch = batch(&snapshot(vec![large]), &p).unwrap();
        let slipped = |value: U256| value * U256::from(9950u64) / U256::from(10_000u64);
        assert_eq!(
            batch.legs.iter().map(|leg| leg.min_out).collect::<Vec<_>>(),
            vec![
                slipped(whole(49_900)),
                slipped(whole(49_800)),
                slipped(whole(19_900))
            ]
        );
        assert_eq!(batch.approvals.len(), 1);
        // Never more than four legs a token: the rest waits for the next batch.
        assert_eq!(
            legs(
                U256::from(10u64).pow(U256::from(12u64)),
                6,
                U256::from(E18),
                &p
            )
            .unwrap()
            .len(),
            4
        );
    }

    #[test]
    fn the_reserve_tops_up_only_an_executor_still_below_its_floor() {
        let p = policy();
        let fee = U256::from(1_000_000_000u64);
        assert_eq!(top_up(wei(15), wei(500), fee, &p).unwrap(), None);
        assert_eq!(top_up(wei(9), wei(500), fee, &p).unwrap(), Some(wei(31)));
        // An empty reserve gives nothing; a short one what it has after gas.
        assert_eq!(
            top_up(wei(9), U256::ZERO, fee, &p).unwrap(),
            Some(U256::ZERO)
        );
        assert_eq!(
            top_up(wei(9), wei(10), fee, &p).unwrap(),
            Some(wei(10) - U256::from(21_000_000_000_000u64))
        );
    }

    #[test]
    fn claims_wait_until_a_position_is_worth_the_minimum() {
        let p = policy();
        let (a, b) = (U256::from(1), U256::from(1) << 160);
        assert_eq!(
            claimable(&[(a, U256::from(99 * E18)), (b, U256::from(100 * E18))], &p),
            vec![b]
        );
    }
}
