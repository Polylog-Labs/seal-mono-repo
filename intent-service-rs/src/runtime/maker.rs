//! The maker this relayer hosts: it answers private RFQ requests from its own inventory, over the
//! relayer's own HTTP routes (`transport::rfq`), and settles each trade itself.
//!
//! 1. `GET /relay/rfq/makers` lists its pairs and bounds.
//! 2. `POST /relay/rfq/quote`: priced from the reference (a Uniswap V3 QuoterV2 quote checked
//!    against Chainlink, Binance spot, or a fixed rate) less the spread and the settlement's
//!    network cost, which the maker pays. A quote takes one of the precommitments made ahead
//!    (`seal rfq precommitment`), so quoting never waits for `seal`. It holds none of the maker's
//!    notes: quotes cost nothing to ask for, so the first taker to accept takes the notes (#374).
//! 3. `POST /relay/rfq/accept` with the taker's leg: the quote must still be valid and its
//!    deadline must leave the proving and settling margin (#359); the leg must pay `makerNote` and
//!    bind this trade (adapter, trade hash, deadline as `expiry`, memo hash, hint) under the
//!    adapter's fee rule; its nullifiers must be unspent and its root known, and its proof must
//!    verify natively. Then the last look (#359): the trade is priced again, and refused when the
//!    fresh price is worse for the maker than the quote by more than `lastLookBps`. One client and
//!    one input note have a bounded number of trades in flight. The rails and the notes are checked
//!    against the trades already in flight, and the notes taken, as the acceptance is admitted.
//! 4. The maker proves its leg and saves the expected payment in the same wallet command
//!    (`seal rfq leg --receive`). After checking both commitments, it submits
//!    `RfqAdapter.settle(makerLeg, takerLeg, terms)` through the executor (`Direct::sponsor`; the
//!    submitter sends a pair, about 160 KB, as a builder bundle where builders are configured).
//! 5. Wallet sync finds the payment even if the maker restarted during settlement.
//!
//! Held notes are released as soon as a trade is refused or fails. Safety rails stop only this
//! maker's quoting: a maximum position per asset, a daily volume cap, a cap on what one position
//! pays out within a rolling window (the kill switch, which pauses quoting when reached),
//! concurrent legs and each client's open quotes. Paper mode quotes and checks acceptances
//! against a stated inventory and counts hypothetical fills; it never proves and never submits.
//! Proving runs `seal`, the command line wallet, as a separate program; this service never
//! links the prover.

use crate::{
    config::{Config, Feed, uint},
    domain::{
        abi::{RfqAdapter, SealPool},
        rfq::{self, Leg, Quote, QuoteRequest, Terms, Venue},
        solver::Venue as SwapVenue,
        stark,
    },
    runtime::{
        direct::{Direct, Sponsored, log},
        nonce::Delay,
        solver::Routes,
    },
    transport::rpc::{Head, Mined, Rpc, now},
};
use alloy::{
    primitives::{Address, B256, Bytes, U256, U512, aliases::U24},
    sol,
    sol_types::{SolCall, SolEvent},
};
use anyhow::{Context as _, Result, anyhow, bail, ensure};
use axum::{Json, Router, extract::State, routing::get};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap, HashSet, VecDeque},
    env, fs,
    future::Future,
    net::SocketAddr,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{process::Command, sync::Notify, time};

sol! {
    interface RfqCalldata {
        function adapter() external view returns (address);
        function publish(bytes data) external returns (address page);
        function settle(address[] pages, bytes tail) external;
        event PagePublished(address indexed page);
    }
    function decimals() external view returns (uint8);
    function factory() external view returns (address);
    function getPool(address tokenA, address tokenB, uint24 fee) external view returns (address);
    function slot0() external view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked);
}

// ---------------------------------------------------------------------------------------------
// Configuration: the file `SEAL_MAKER_CONFIG` names (JSON, or TOML with the same fields).

fn yes() -> bool {
    true
}
fn default_id() -> String {
    "desk".into()
}
pub(crate) fn default_cli() -> PathBuf {
    "seal-cli/target/release/seal".into()
}
fn default_spread() -> u32 {
    30
}
fn default_validity() -> u64 {
    20
}
fn default_deadline() -> u64 {
    90
}
fn default_margin() -> u64 {
    45
}
fn default_last_look() -> u32 {
    10
}
fn default_concurrency() -> usize {
    2
}
fn default_tolerance() -> u32 {
    100
}
fn default_price_age() -> u64 {
    3600
}
fn default_pool_fee() -> u32 {
    500
}
fn default_feed_decimals() -> u8 {
    8
}
fn default_weth() -> Address {
    // Ethereum's WETH, which the venue trades for the pool's ETH positions.
    "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2"
        .parse()
        .expect("WETH")
}
fn default_kill_window() -> u64 {
    3600
}
fn default_kill_pause() -> u64 {
    600
}
fn default_open_quotes() -> usize {
    16
}
fn default_settle_gas() -> u64 {
    // Two transfer budgets. The Ethereum fork rehearsal used 10,035,827 gas.
    11_200_000
}
fn default_gas_multiplier() -> u32 {
    // Use the relayer's standard 10% markup. Explicit operator settings still apply.
    11_000
}
fn default_max_gas_price() -> String {
    "50000000000".into()
}
fn default_gas_share() -> u32 {
    100
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MakerConfig {
    /// Quote and count hypothetical fills only: never prove, never submit.
    #[serde(default = "yes")]
    pub paper: bool,
    /// The name `/relay/rfq/makers` and each quote give this maker.
    #[serde(default = "default_id")]
    pub id: String,
    /// The chain endpoint for prices and for `seal`; else `SEAL_RPC_URL`, else the relayer's.
    #[serde(default)]
    pub rpc_url: Option<String>,
    /// Loopback address of `/maker/status`; none serves it.
    #[serde(default)]
    pub status: Option<String>,
    /// The `seal` binary.
    #[serde(default = "default_cli")]
    pub cli: PathBuf,
    /// The deployment JSON `seal --config` reads: its `sealPool` section names the pool and the
    /// RFQ adapter.
    #[serde(default)]
    pub deployment: Option<PathBuf>,
    /// The maker's `seal` wallet file (`seal --db`).
    #[serde(default)]
    pub db: Option<PathBuf>,
    /// The Ethereum key file that opens the wallet and pays its root commitments
    /// (`seal --key-file`).
    #[serde(default)]
    pub key_file: Option<PathBuf>,
    /// The maker's margin under the reference price.
    #[serde(default = "default_spread")]
    pub spread_bps: u32,
    /// Minimum retained value in buy shares after repricing the sale and gas.
    /// Includes the operator's reserve for replenishing the inventory.
    #[serde(default)]
    pub min_edge_bps: u32,
    /// Bounds of a request's sell shares.
    pub min_shares: String,
    pub max_shares: String,
    /// How long a quote can be accepted: 1 to 300 s.
    #[serde(default = "default_validity")]
    pub quote_validity_secs: u64,
    /// Seconds from the quote to its trade's deadline, at most 600: at least the validity and the
    /// proving and settling margin.
    #[serde(default = "default_deadline")]
    pub deadline_secs: u64,
    /// What an accepted trade needs before its deadline: the maker's proof and the settlement's
    /// inclusion. An acceptance that leaves less is refused.
    #[serde(default = "default_margin")]
    pub settle_margin_secs: u64,
    /// Last look: how much worse for the maker than the quote the fresh price may be at
    /// acceptance.
    #[serde(default = "default_last_look")]
    pub last_look_bps: u32,
    /// Trades proving or settling at once. One `seal` wallet proves one leg at a time.
    #[serde(default = "default_concurrency")]
    pub max_concurrent_legs: usize,
    /// What the maker quotes, from the taker's side: she sells `sellPosition` and receives
    /// `buyPosition`, which the maker pays from its inventory.
    pub pairs: Vec<Pair>,
    pub prices: Prices,
    #[serde(default)]
    pub rails: Rails,
    /// Starting inventory in paper mode, instead of the wallet's balance.
    #[serde(default)]
    pub paper_inventory: Vec<Holding>,
    /// The settlement's gas, priced into quotes.
    #[serde(default)]
    pub gas: Option<GasPricing>,
}

/// One pair, from the taker's side. Positions are `uint256` ids (`0x` and 64 hex digits).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Pair {
    pub sell_position: U256,
    pub buy_position: U256,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Prices {
    /// `uniswap` (a QuoterV2 quote with a Chainlink check), `binance` or `fixed`.
    pub source: String,
    #[serde(default)]
    pub quoter: Option<Address>,
    #[serde(default = "default_pool_fee")]
    pub pool_fee: u32,
    /// Fee tiers to try. An empty list uses poolFee.
    #[serde(default)]
    pub fee_tiers: Vec<u32>,
    /// Intermediate tokens for paths through two Uniswap V3 pools.
    #[serde(default)]
    pub via: Vec<Address>,
    /// Optional read-only archive endpoint for a pool's reference market.
    #[serde(default)]
    pub reference_rpc_url: Option<String>,
    /// Block of the reference market when read through a separate endpoint.
    #[serde(default)]
    pub reference_block: Option<u64>,
    /// Refuse to quote when the references disagree by more than this.
    #[serde(default = "default_tolerance")]
    pub tolerance_bps: u32,
    /// For dollar stablecoin pairs, independently stop on either depeg.
    #[serde(default)]
    pub max_peg_deviation_bps: Option<u32>,
    /// Refuse to quote on a Chainlink answer older than this.
    #[serde(default = "default_price_age")]
    pub max_age_secs: u64,
    /// USD feeds by the pool's token (ETH is the zero address).
    #[serde(default)]
    pub feeds: Vec<PriceFeed>,
    /// Also check against Binance spot prices (each feed's `binance` symbol).
    #[serde(default)]
    pub binance: bool,
    /// `source = "fixed"`: buy shares paid per sell share, as a fraction.
    #[serde(default)]
    pub fixed: Vec<FixedRate>,
    /// The token the venue trades for the pool's ETH.
    #[serde(default = "default_weth")]
    pub weth: Address,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PriceFeed {
    pub token: Address,
    /// The token's Chainlink USD feed. Not needed by `source = "binance"`.
    #[serde(default)]
    pub feed: Address,
    /// A Chainlink USD price composed from multiple feeds, such as WBTC/BTC × BTC/USD.
    #[serde(default)]
    pub oracle: Vec<Feed>,
    #[serde(default = "default_feed_decimals")]
    pub decimals: u8,
    /// Binance symbol quoting this token in USD terms, such as `ETHUSDT`. `USDT` prices the token
    /// at exactly 1.
    #[serde(default)]
    pub binance: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FixedRate {
    pub sell_position: U256,
    pub buy_position: U256,
    pub numerator: String,
    pub denominator: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Rails {
    /// Reserve volume before submitting and retain the counters across restarts.
    #[serde(default)]
    pub persist_limits: bool,
    /// Most shares of a position the maker will hold after a fill.
    #[serde(default)]
    pub max_position: Vec<Holding>,
    /// Most shares of a position the maker pays out per UTC day.
    #[serde(default)]
    pub daily_volume: Vec<Holding>,
    /// The kill switch: shares of a position paid out within this rolling window that pause
    /// quoting for `killSwitchPauseSecs`.
    #[serde(default = "default_kill_window")]
    pub kill_switch_window_secs: u64,
    #[serde(default)]
    pub max_window_notional: Vec<Holding>,
    #[serde(default = "default_kill_pause")]
    pub kill_switch_pause_secs: u64,
    /// Quotes one client asked for and nobody accepted yet, at once. They hold no notes, so one
    /// client's quotes never refuse another's.
    #[serde(default = "default_open_quotes")]
    pub max_open_quotes: usize,
    /// Deprecated and ignored: quotes hold no notes since #374. Still read, so that a
    /// configuration written for an earlier release loads after `git pull`; `load` notes it.
    #[serde(default, skip_serializing)]
    pub max_quoted_share_bps: Option<u32>,
}

impl Default for Rails {
    fn default() -> Self {
        Self {
            persist_limits: false,
            max_position: Vec::new(),
            daily_volume: Vec::new(),
            kill_switch_window_secs: default_kill_window(),
            max_window_notional: Vec::new(),
            kill_switch_pause_secs: default_kill_pause(),
            max_open_quotes: default_open_quotes(),
            max_quoted_share_bps: None,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Holding {
    pub position: U256,
    pub shares: String,
}

/// The settlement's gas, which the maker pays, charged to each quote in the shares it pays.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GasPricing {
    #[serde(default)]
    pub enabled: bool,
    /// The Chainlink ETH/USD feed (Ethereum: 0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419).
    #[serde(default)]
    pub eth_usd_feed: Option<Address>,
    #[serde(default = "default_feed_decimals")]
    pub eth_usd_decimals: u8,
    /// Or a Binance symbol for ETH in USDT, such as `ETHUSDT`.
    #[serde(default)]
    pub eth_binance: Option<String>,
    /// Gas of one `RfqAdapter.settle` with two proofs.
    #[serde(default = "default_settle_gas")]
    pub settle_gas: u64,
    /// Safety multiplier on the live gas price, in basis points.
    #[serde(default = "default_gas_multiplier")]
    pub multiplier_bps: u32,
    /// The highest gas price (base fee and tip, in wei) the maker quotes at. Above it quoting
    /// stops; a price that cannot be read is priced at this cap.
    #[serde(default = "default_max_gas_price")]
    pub max_gas_price_wei: String,
    /// The most the network cost may be of what a quote pays, in basis points.
    #[serde(default = "default_gas_share")]
    pub max_share_bps: u32,
}

fn shares_of(text: &str, name: &str) -> Result<U256> {
    let value = uint(text).with_context(|| format!("{name} must be a decimal integer"))?;
    ensure!(value < (U256::from(1) << 128), "{name} must fit 128 bits");
    Ok(value)
}

fn holdings(list: &[Holding], name: &str) -> Result<BTreeMap<U256, U256>> {
    let mut map = BTreeMap::new();
    for holding in list {
        stark::position_parts(holding.position).with_context(|| format!("{name}: position"))?;
        ensure!(
            map.insert(holding.position, shares_of(&holding.shares, name)?)
                .is_none(),
            "{name} names a position twice"
        );
    }
    Ok(map)
}

fn symbol_ok(symbol: &str) -> bool {
    (1..=20).contains(&symbol.len()) && symbol.bytes().all(|b| b.is_ascii_alphanumeric())
}

impl MakerConfig {
    /// Reads the maker's configuration: JSON when the file ends in `.json`, else TOML.
    pub fn load(path: &Path) -> Result<Self> {
        let text = fs::read_to_string(path).context("Cannot read the maker configuration")?;
        let config: Self = if path.extension().is_some_and(|e| e == "json") {
            serde_json::from_str(&text).context("Invalid maker configuration JSON")?
        } else {
            toml::from_str(&text)
                .map_err(|e| anyhow!("Invalid maker configuration: {}", e.message()))?
        };
        ensure!(
            config.prices.source != testnet::PARITY,
            "Sepolia parity is reserved for the built-in maker"
        );
        config.validate()?;
        if config.rails.max_quoted_share_bps.is_some() {
            log(
                "maker setting ignored",
                json!({"setting":"rails.maxQuotedShareBps","reason":"quotes hold no notes; remove it"}),
            );
        }
        Ok(config)
    }

    pub fn validate(&self) -> Result<()> {
        ensure!(
            (1..=32).contains(&self.id.len())
                && self
                    .id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'),
            "id: 1 to 32 letters, digits, '-' or '_'"
        );
        if !self.paper {
            ensure!(
                self.deployment.is_some() && self.db.is_some() && self.key_file.is_some(),
                "A live maker needs deployment, db and keyFile for seal"
            );
        }
        if let Some(status) = &self.status {
            let status: SocketAddr = status.parse().context("Invalid status address")?;
            ensure!(status.ip().is_loopback(), "Serve /maker/status on loopback");
        }
        let (min, max) = (
            shares_of(&self.min_shares, "minShares")?,
            shares_of(&self.max_shares, "maxShares")?,
        );
        ensure!(!min.is_zero() && min <= max, "Invalid share bounds");
        ensure!(self.spread_bps < 10_000, "spreadBps must be below 10000");
        ensure!(
            self.min_edge_bps <= self.spread_bps,
            "minEdgeBps must not exceed spreadBps"
        );
        if let Some(peg) = self.prices.max_peg_deviation_bps {
            ensure!(
                self.prices.source == "uniswap" && (1..=1000).contains(&peg),
                "maxPegDeviationBps requires Uniswap with USD feeds and 1 to 1000 bps"
            );
        }
        ensure!(
            (1..=300).contains(&self.quote_validity_secs)
                && (10..=600).contains(&self.settle_margin_secs)
                && self.deadline_secs >= self.quote_validity_secs + self.settle_margin_secs
                && self.deadline_secs <= 600,
            "Quotes last 1 to 300 s, and settle by a deadline at least settleMarginSecs (10 to 600 s) later, within ten minutes"
        );
        ensure!(self.last_look_bps <= 1_000, "lastLookBps is at most 1000");
        ensure!(
            (1..=64).contains(&self.max_concurrent_legs),
            "maxConcurrentLegs is 1 to 64"
        );
        ensure!(
            (1..=128).contains(&self.pairs.len()),
            "List one to 128 pairs"
        );
        for pair in &self.pairs {
            stark::position_parts(pair.sell_position).context("Invalid pair")?;
            stark::position_parts(pair.buy_position).context("Invalid pair")?;
            ensure!(pair.sell_position != pair.buy_position, "Invalid pair");
        }
        match self.prices.source.as_str() {
            testnet::PARITY => {}
            "fixed" => {
                for pair in &self.pairs {
                    let rate = self
                        .prices
                        .fixed
                        .iter()
                        .find(|r| {
                            r.sell_position == pair.sell_position
                                && r.buy_position == pair.buy_position
                        })
                        .context("Every pair needs a fixed rate")?;
                    ensure!(
                        !uint(&rate.numerator)?.is_zero() && !uint(&rate.denominator)?.is_zero(),
                        "Invalid fixed rate"
                    );
                }
            }
            "uniswap" => {
                ensure!(
                    self.prices.quoter.is_some_and(|q| !q.is_zero())
                        && (1..1_000_000).contains(&self.prices.pool_fee),
                    "The uniswap source needs a quoter and a pool fee"
                );
                ensure!(
                    !self.prices.feeds.is_empty(),
                    "The uniswap source needs Chainlink feeds for its check"
                );
                ensure!(
                    self.prices.fee_tiers.len() <= 8
                        && self
                            .prices
                            .fee_tiers
                            .iter()
                            .all(|tier| (1..1_000_000).contains(tier))
                        && self.prices.via.len() <= 8
                        && self.prices.via.iter().all(|token| !token.is_zero()),
                    "Invalid Uniswap route configuration"
                );
                ensure!(
                    self.prices.reference_rpc_url.is_some()
                        == self.prices.reference_block.is_some(),
                    "A separate reference RPC requires a reference block"
                );
            }
            "binance" => {
                ensure!(
                    !self.prices.feeds.is_empty()
                        && self
                            .prices
                            .feeds
                            .iter()
                            .all(|f| f.binance.as_deref().is_some_and(symbol_ok)),
                    "The binance source needs a Binance symbol for every token"
                );
            }
            _ => bail!("prices.source must be fixed, uniswap or binance"),
        }
        ensure!(
            (1..=5000).contains(&self.prices.tolerance_bps)
                && (1..=86400).contains(&self.prices.max_age_secs),
            "Invalid price tolerance or age"
        );
        holdings(&self.rails.max_position, "maxPosition")?;
        holdings(&self.rails.daily_volume, "dailyVolume")?;
        holdings(&self.rails.max_window_notional, "maxWindowNotional")?;
        holdings(&self.paper_inventory, "paperInventory")?;
        let rails = &self.rails;
        ensure!(
            (60..=86400).contains(&rails.kill_switch_window_secs)
                && (1..=86400).contains(&rails.kill_switch_pause_secs)
                && (1..=4096).contains(&rails.max_open_quotes),
            "Invalid safety rails"
        );
        if let Some(gas) = self.gas.as_ref().filter(|g| g.enabled) {
            ensure!(
                gas.eth_usd_feed.is_some_and(|f| !f.is_zero()) != gas.eth_binance.is_some(),
                "gas needs one ETH price: ethUsdFeed or ethBinance"
            );
            ensure!(
                gas.eth_binance.as_deref().is_none_or(symbol_ok),
                "Invalid gas.ethBinance symbol"
            );
            let cap = uint(&gas.max_gas_price_wei).context("gas.maxGasPriceWei")?;
            ensure!(
                !cap.is_zero()
                    && cap <= U256::from(10_000_000_000_000u64)
                    && (10_000..=100_000).contains(&gas.multiplier_bps)
                    && (1..=10_000).contains(&gas.max_share_bps)
                    && (1..=30_000_000).contains(&gas.settle_gas),
                "Invalid gas pricing"
            );
        }
        Ok(())
    }

    fn bounds(&self) -> (U256, U256) {
        (
            uint(&self.min_shares).unwrap_or_default(),
            uint(&self.max_shares).unwrap_or_default(),
        )
    }

    /// The built-in maker accepts Aave shares as well as idle units. Its asset
    /// limit is checked again after previewRedeem at the quote block.
    fn pair_max_shares(&self, sell: U256) -> Option<U256> {
        if self.prices.source == testnet::PARITY && sell.bit(160) {
            // SealPool.VIRTUAL_SHARES per underlying unit at initial deposit.
            Some(self.bounds().1 * U256::from(1_000_000))
        } else {
            None
        }
    }

    /// The positions the maker is paid in: one precommitment pool each.
    fn receives(&self) -> Vec<U256> {
        let mut positions: Vec<U256> = self.pairs.iter().map(|p| p.sell_position).collect();
        positions.sort();
        positions.dedup();
        positions
    }
}

// ---------------------------------------------------------------------------------------------
// What the maker drives: its wallet (`seal`), the chain, and the executor.

/// One spendable note in the maker's wallet, as `seal balance` lists it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Held {
    pub position: U256,
    pub commitment: U256,
    pub shares: U256,
    /// Backs an open intent or a live leg: `seal` spends it for nothing else.
    pub reserved: bool,
}

/// What the wallet holds: shares by position, and the notes behind them.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Inventory {
    pub balances: BTreeMap<U256, U256>,
    pub notes: Vec<Held>,
}

/// What `seal rfq leg` is asked to prove.
#[derive(Clone, Debug, PartialEq)]
pub struct LegRequest {
    pub position: U256,
    pub shares: U256,
    pub to_precommitment: B256,
    pub trade_hash: B256,
    pub adapter: Address,
    pub deadline: u64,
    /// The notes, by commitment, the quote held: the leg spends only these.
    pub notes: Vec<U256>,
    /// The taker's leg's root. `RfqAdapter.settle` runs the maker's leg first, and its outputs
    /// move the pool's tree: a taker's leg proved against the current, uncommitted root is only
    /// accepted after that when the maker's leg names the same root and commits it inline.
    pub taker_root: B256,
    /// The wallet must save this opening before returning the leg.
    pub receive: ExpectedPayment,
}

/// A proved leg.
#[derive(Clone, Debug)]
pub struct ProvedLeg {
    pub leg: Leg,
    /// Output 0: the note it pays the taker.
    pub note: B256,
    /// The incoming note recorded in the maker's wallet.
    pub receives: B256,
    /// Commitments of the notes it spends.
    pub spent: Vec<U256>,
}

/// The note the taker's leg pays the maker if the pair settles.
#[derive(Clone, Debug, PartialEq)]
pub struct ExpectedPayment {
    pub position: U256,
    pub shares: U256,
    pub precommitment: B256,
}

/// The maker's wallet. Each call runs `seal` once.
pub(crate) trait Wallet: Send + Sync + 'static {
    fn balances(&self) -> impl Future<Output = Result<Inventory>> + Send;
    fn precommitment(&self, position: U256) -> impl Future<Output = Result<B256>> + Send;
    fn leg(&self, request: &LegRequest) -> impl Future<Output = Result<ProvedLeg>> + Send;
}

/// A reference price: the buy shares a request's sell shares are worth.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Reference {
    /// What the sell shares fetch on the reference venue: the executable side, after its fee and
    /// the size's price impact. Quotes are priced from it.
    pub buy_shares: U256,
    /// Buy-side tokens the sell shares fetch there, which turn the network cost into shares.
    pub buy_assets: U256,
}

/// Why a price was refused.
#[derive(Debug)]
pub struct PriceStop(pub &'static str);
impl std::fmt::Display for PriceStop {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}
impl std::error::Error for PriceStop {}

pub(crate) trait Chain: Send + Sync + 'static {
    fn reference(
        &self,
        prices: &Prices,
        sell: U256,
        buy: U256,
        shares: U256,
    ) -> impl Future<Output = Result<Reference>> + Send;
    /// What gas costs now and what converts it into `position`'s token.
    fn gas_market(
        &self,
        prices: &Prices,
        gas: &GasPricing,
        position: U256,
    ) -> impl Future<Output = Result<GasMarket>> + Send;
    /// Whether any of `nullifiers` is spent in the pool.
    fn spent(&self, nullifiers: [B256; 2]) -> impl Future<Output = Result<bool>> + Send;
    /// Whether the pool accepts a proof against `root`: committed, or its current root.
    fn root_known(&self, root: B256) -> impl Future<Output = Result<bool>> + Send;
}

/// Submits a settlement and waits for it.
pub(crate) trait Settler: Send + Sync + 'static {
    /// Sends `RfqAdapter.settle` calldata before `deadline`; the transaction hash once it is
    /// mined and emitted `RfqSettled(tradeHash)`.
    fn settle(
        &self,
        input: Bytes,
        trade_hash: B256,
        deadline: u64,
    ) -> impl Future<Output = Result<B256>> + Send;
}

/// The gas price, and the prices that turn gas into the token a quote pays.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct GasMarket {
    /// The next block's base fee plus the tip recent blocks paid, in wei. `None` when the chain's
    /// answer could not be read.
    pub price_wei: Option<U256>,
    /// USD per ETH and per token paid, 18 decimals. Zero when it could not be read.
    pub eth_usd: U256,
    pub token_usd: U256,
    pub token_decimals: u8,
}

/// What `units` of gas cost, in base units of the token `market` prices, at the gas price times
/// `multiplierBps`, rounded up. A gas price that cannot be read, or reads zero, is priced at
/// `maxGasPriceWei`. A price above the cap, or no ETH or token price, refuses.
pub fn gas_cost(gas: &GasPricing, market: &GasMarket, units: U256) -> Result<U256> {
    let cap = uint(&gas.max_gas_price_wei)?;
    let price = market.price_wei.filter(|p| !p.is_zero()).unwrap_or(cap);
    ensure!(price <= cap, PriceStop("gas_above_cap"));
    ensure!(
        !market.eth_usd.is_zero() && !market.token_usd.is_zero() && market.token_decimals <= 36,
        PriceStop("gas_unpriced")
    );
    let ten = U512::from(10);
    let numerator = U512::from(units)
        .checked_mul(U512::from(price))
        .and_then(|n| n.checked_mul(U512::from(gas.multiplier_bps)))
        .and_then(|n| n.checked_mul(U512::from(market.eth_usd)))
        .and_then(|n| n.checked_mul(ten.pow(U512::from(market.token_decimals))))
        .ok_or(PriceStop("gas_unpriced"))?;
    let denominator =
        U512::from(10_000u64) * ten.pow(U512::from(18u64)) * U512::from(market.token_usd);
    let cost = numerator.div_ceil(denominator);
    ensure!(cost < U512::from(1) << 128, PriceStop("gas_unpriced"));
    Ok(cost.to::<U256>())
}

/// `cost` in the paid token, in the paid position's shares at the reference's own rate, rounded
/// up.
pub fn cost_in_shares(cost: U256, reference: &Reference) -> Result<U256> {
    ensure!(!reference.buy_assets.is_zero(), PriceStop("gas_unpriced"));
    Ok(cost
        .saturating_mul(reference.buy_shares)
        .div_ceil(reference.buy_assets))
}

/// Of `notes`, sorted by shares from the smallest, the one or two whose shares cover `shares`
/// and add up to the least (`seal rfq leg` spends one or two); a single note wins a tie.
fn smallest_cover(notes: &[&Held], shares: U256) -> Option<Vec<U256>> {
    let single = notes.iter().find(|n| n.shares >= shares);
    let mut best: Option<(U256, Vec<U256>)> = single.map(|n| (n.shares, vec![n.commitment]));
    if notes.len() >= 2 {
        let (mut low, mut high) = (0, notes.len() - 1);
        while low < high {
            let sum = notes[low].shares.saturating_add(notes[high].shares);
            if sum >= shares {
                if best.as_ref().is_none_or(|(total, _)| sum < *total) {
                    best = Some((sum, vec![notes[high].commitment, notes[low].commitment]));
                }
                high -= 1;
            } else {
                low += 1;
            }
        }
    }
    best.map(|(_, chosen)| chosen)
}

/// A uniformly random canonical digest, as a `bytes32`: the precommitment of a paper quote.
fn random_digest() -> B256 {
    use rand::Rng;
    let mut rng = rand::thread_rng();
    let mut word = [0u8; 32];
    for chunk in word.chunks_exact_mut(4) {
        chunk.copy_from_slice(&rng.gen_range(0..stark::P).to_be_bytes());
    }
    B256::from(word)
}

fn random_word() -> B256 {
    let mut word = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut word);
    B256::from(word)
}

// ---------------------------------------------------------------------------------------------
// The desk: quotes, acceptances and trades.

/// Why the maker refuses a request, as the route answers it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Refusal {
    pub status: u16,
    pub code: &'static str,
    pub message: String,
}

impl Refusal {
    fn new(status: u16, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
        }
    }
}

/// Precommitments made ahead per position the maker is paid in.
const PRECOMMITMENTS: usize = 4;
/// Seconds between inventory reads while nothing changed.
const INVENTORY_SECONDS: u64 = 30;

/// A quote, from issue until its trade ends.
#[derive(Clone, Debug)]
struct Open {
    quote: Quote,
    terms: Terms,
    pair: Pair,
    sell_shares: U256,
    buy_shares: U256,
    /// What the maker's leg pays: `takerNote`'s precommitment.
    taker_precommitment: B256,
    /// Who asked for it, for the per-client cap on open quotes.
    client: Vec<u8>,
    /// The maker's notes that pay it: none until it is accepted.
    notes: Vec<U256>,
    valid_until: u64,
    /// Accepted: its leg is being checked.
    accepted: bool,
}

/// A trade in flight: its quote, the taker's leg, and whose it is.
#[derive(Clone, Debug)]
struct Live {
    open: Open,
    leg: Leg,
    client: Vec<u8>,
    nullifiers: [B256; 2],
    /// The root the taker's leg names.
    root: B256,
}

struct TradeRecord {
    view: rfq::Trade,
    live: Option<Live>,
}

#[derive(Default)]
struct DeskState {
    inventory: Option<Inventory>,
    inventory_at: u64,
    inventory_failures: u32,
    /// A trade ended: read the inventory again.
    stale: bool,
    precommitments: BTreeMap<U256, Vec<B256>>,
    quotes: HashMap<String, Open>,
    trades: HashMap<B256, TradeRecord>,
    order: VecDeque<B256>,
    /// Trades in flight per client.
    clients: HashMap<Vec<u8>, u32>,
    /// The taker nullifiers of trades in flight.
    busy: HashSet<B256>,
    /// Notes settled legs spent, until the wallet stops listing them.
    spent: HashSet<U256>,
    payouts: limits::Payouts,
    counters: BTreeMap<&'static str, u64>,
}

type Clock = Arc<dyn Fn() -> u64 + Send + Sync>;
/// Verifies a leg's proof against its public values.
type Verifier = fn(&stark::TransactValues, &[u8]) -> Result<()>;

fn verify(values: &stark::TransactValues, proof: &[u8]) -> Result<()> {
    values.verify(proof)
}

pub(crate) struct Desk<W, C, S> {
    config: MakerConfig,
    venue: Venue,
    open_trades_per_client: u32,
    max_trades: usize,
    wallet: W,
    chain: C,
    settler: S,
    state: Mutex<DeskState>,
    ledger: Option<limits::Ledger>,
    /// Signalled when the wallet has work: a quote took a precommitment, a trade ended.
    wake: Notify,
    clock: Clock,
    verifier: Verifier,
}

pub(crate) struct CheckedQuoteRequest {
    pair: Pair,
    sell_shares: U256,
    taker_precommitment: B256,
}

impl<W: Wallet, C: Chain, S: Settler> Desk<W, C, S> {
    pub(crate) fn new(
        config: MakerConfig,
        venue: Venue,
        limits: &crate::config::Rfq,
        wallet: W,
        chain: C,
        settler: S,
    ) -> Result<Self> {
        config.validate()?;
        let (ledger, payouts) = limits::Ledger::open(&config, venue)?;
        let mut state = DeskState {
            payouts,
            ..Default::default()
        };
        if config.paper {
            state.inventory = Some(Inventory {
                balances: holdings(&config.paper_inventory, "paperInventory")?,
                notes: Vec::new(),
            });
        }
        Ok(Self {
            config,
            venue,
            open_trades_per_client: limits.open_trades_per_client,
            max_trades: limits.max_trades,
            wallet,
            chain,
            settler,
            ledger,
            state: Mutex::new(state),
            wake: Notify::new(),
            clock: Arc::new(now),
            verifier: verify,
        })
    }

    #[cfg(test)]
    pub(crate) fn with_clock(mut self, clock: Clock) -> Self {
        self.clock = clock;
        self
    }

    /// A verifier for placeholder proofs.
    #[cfg(test)]
    pub(crate) fn with_verifier(mut self, verifier: Verifier) -> Self {
        self.verifier = verifier;
        self
    }

    fn time(&self) -> u64 {
        (self.clock)()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, DeskState> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// `GET /relay/rfq/makers`: this maker.
    pub(crate) fn listing(&self) -> rfq::Desk {
        rfq::Desk {
            id: self.config.id.clone(),
            pairs: self
                .config
                .pairs
                .iter()
                .map(|p| rfq::Pair {
                    sell_position: rfq::position_word(p.sell_position),
                    buy_position: rfq::position_word(p.buy_position),
                    max_shares: self
                        .config
                        .pair_max_shares(p.sell_position)
                        .map(|n| n.to_string()),
                })
                .collect(),
            min_shares: self.config.min_shares.clone(),
            max_shares: self.config.max_shares.clone(),
            quote_seconds: self.config.quote_validity_secs,
            deadline_seconds: self.config.deadline_secs,
        }
    }

    pub(crate) fn quote_request(
        &self,
        request: QuoteRequest,
    ) -> Result<CheckedQuoteRequest, Refusal> {
        let config = &self.config;
        let pair = Pair {
            sell_position: U256::from_be_bytes(request.sell_position.0),
            buy_position: U256::from_be_bytes(request.buy_position.0),
        };
        if !config.pairs.contains(&pair) {
            return Err(Refusal::new(
                422,
                "pair_not_quoted",
                "This maker does not quote this pair.",
            ));
        }
        let sell_shares = uint(&request.sell_shares).map_err(|_| {
            Refusal::new(400, "invalid_request", "sellShares is a decimal integer.")
        })?;
        let (min, default_max) = config.bounds();
        let max = config
            .pair_max_shares(pair.sell_position)
            .unwrap_or(default_max);
        if sell_shares < min || sell_shares > max {
            return Err(Refusal::new(
                422,
                "size_out_of_range",
                format!("sellShares must be between {min} and {max}."),
            ));
        }
        if stark::note_commitment(request.taker_precommitment, pair.buy_position, 1).is_err() {
            return Err(Refusal::new(
                400,
                "invalid_precommitment",
                "takerPrecommitment is not a canonical digest.",
            ));
        }
        Ok(CheckedQuoteRequest {
            pair,
            sell_shares,
            taker_precommitment: request.taker_precommitment,
        })
    }

    /// `POST /relay/rfq/quote` from `client`. The HTTP handler checked the local terms before
    /// spending work. The quote holds no notes: they are checked here against the trades in flight,
    /// and taken when a taker accepts.
    pub(crate) async fn quote(
        &self,
        client: Vec<u8>,
        request: CheckedQuoteRequest,
    ) -> Result<Quote, Refusal> {
        let config = &self.config;
        let CheckedQuoteRequest {
            pair,
            sell_shares,
            taker_precommitment,
        } = request;
        {
            let mut state = self.lock();
            let time = self.time();
            self.prune(&mut state, time);
            self.available(&state, time)?;
            if let Err(refusal) = self.open_quotes(&state, &client) {
                return Err(self.refused(&mut state, refusal));
            }
        }
        let reference = self
            .chain
            .reference(
                &config.prices,
                pair.sell_position,
                pair.buy_position,
                sell_shares,
            )
            .await
            .map_err(|error| self.unpriced(&error))?;
        if config.prices.source == testnet::PARITY {
            let (min, max) = config.bounds();
            if !(min..=max).contains(&reference.buy_assets) {
                return Err(Refusal::new(
                    422,
                    "size_out_of_range",
                    "Sell between 1 and 50,000 test tokens.",
                ));
            }
        }
        let network_shares = self
            .network_shares(pair.buy_position, &reference)
            .await
            .map_err(|error| self.unpriced(&error))?;
        if let Some(gas) = config.gas.as_ref().filter(|g| g.enabled)
            && network_shares.saturating_mul(U256::from(10_000))
                > reference
                    .buy_shares
                    .saturating_mul(U256::from(gas.max_share_bps))
        {
            return Err(Refusal::new(
                422,
                "size_too_small",
                "The network cost is too large a share of this trade.",
            ));
        }
        let buy_shares = rfq::offer(reference.buy_shares, config.spread_bps, network_shares)
            .filter(|shares| *shares < U256::from(1) << 128)
            .ok_or_else(|| Refusal::new(422, "size_too_small", "The price rounds to nothing."))?;
        let mut state = self.lock();
        let time = self.time();
        self.prune(&mut state, time);
        self.available(&state, time)?;
        // Concurrent requests can all pass the early check while pricing.
        if let Err(refusal) = self.open_quotes(&state, &client) {
            return Err(self.refused(&mut state, refusal));
        }
        // Whether the maker could pay it now. Nothing is held: other quotes may count the same
        // room and notes, and the first acceptance takes them.
        if let Err(refusal) = self.room(&state, &pair, sell_shares, buy_shares, time) {
            return Err(self.refused(&mut state, refusal));
        }
        if !config.paper
            && let Err(refusal) = self.choose_notes(&state, pair.buy_position, buy_shares)
        {
            return Err(self.refused(&mut state, refusal));
        }
        let maker_precommitment = if config.paper {
            random_digest()
        } else {
            match state
                .precommitments
                .get_mut(&pair.sell_position)
                .and_then(Vec::pop)
            {
                Some(pre) => pre,
                None => {
                    self.wake.notify_one();
                    return Err(self.refused(
                        &mut state,
                        Refusal::new(503, "not_ready", "The maker is not ready. Retry shortly."),
                    ));
                }
            }
        };
        let quote_id = hex::encode(random_word());
        let deadline = time + config.deadline_secs;
        let valid_until = time + config.quote_validity_secs;
        let quote = Quote::new(
            &self.venue,
            rfq::QuoteTerms {
                quote_id: quote_id.clone(),
                maker: config.id.clone(),
                sell_position: pair.sell_position,
                buy_position: pair.buy_position,
                sell_shares: sell_shares.to(),
                buy_shares: buy_shares.to(),
                maker_precommitment,
                taker_precommitment,
                nonce: random_word(),
                deadline,
                valid_until,
            },
        );
        let mut quote = match quote {
            Ok(quote) => quote,
            Err(_) => {
                if !config.paper {
                    state
                        .precommitments
                        .entry(pair.sell_position)
                        .or_default()
                        .push(maker_precommitment);
                }
                return Err(Refusal::new(
                    400,
                    "invalid_precommitment",
                    "takerPrecommitment cannot be paid.",
                ));
            }
        };
        quote.costs = Some(rfq::QuoteCosts {
            network_shares: network_shares.to_string(),
            spread_shares: (reference.buy_shares - buy_shares - network_shares).to_string(),
        });
        let terms = quote.terms().expect("a quote's own terms");
        state.quotes.insert(
            quote_id,
            Open {
                quote: quote.clone(),
                terms,
                pair,
                sell_shares,
                buy_shares,
                taker_precommitment,
                client,
                notes: Vec::new(),
                valid_until,
                accepted: false,
            },
        );
        *state.counters.entry("quotes").or_default() += 1;
        drop(state);
        self.wake.notify_one();
        Ok(quote)
    }

    /// `POST /relay/rfq/accept`: checks the taker's leg and the price, then proves and settles in
    /// a task of its own. `client` names who accepted, for the per-client cap.
    pub(crate) async fn accept(
        self: &Arc<Self>,
        client: Vec<u8>,
        accept: rfq::Accept,
    ) -> Result<rfq::Trade, Refusal> {
        let config = &self.config;
        // Checks of the quote and the leg that read nothing.
        let (open, values) = {
            let mut state = self.lock();
            let time = self.time();
            let Some(open) = state.quotes.get(&accept.quote_id).cloned() else {
                return Err(Refusal::new(
                    404,
                    "unknown_quote",
                    "No such quote: it expired or was never issued.",
                ));
            };
            if open.accepted {
                return Err(Refusal::new(
                    409,
                    "quote_taken",
                    "This quote is already accepted.",
                ));
            }
            if time > open.valid_until {
                state.quotes.remove(&accept.quote_id);
                return Err(self.refused(
                    &mut state,
                    Refusal::new(
                        410,
                        "quote_expired",
                        "The quote expired. Ask for a new one.",
                    ),
                ));
            }
            // Expiry (#359): the leg binds `expiry = deadline` (its context is checked below),
            // and the deadline must leave the maker time to prove and settle.
            if open.terms.deadline < time + config.settle_margin_secs {
                state.quotes.remove(&accept.quote_id);
                return Err(self.refused(
                    &mut state,
                    Refusal::new(
                        410,
                        "deadline_too_close",
                        "The trade's deadline leaves too little time to settle.",
                    ),
                ));
            }
            if let Some((reason, _)) = self.halt(&mut state, time) {
                state.quotes.remove(&accept.quote_id);
                return Err(Refusal::new(503, "maker_paused", reason));
            }
            if state.clients.get(&client).copied().unwrap_or(0) >= self.open_trades_per_client {
                return Err(self.refused(
                    &mut state,
                    Refusal::new(
                        429,
                        "too_many_trades",
                        "This client has as many trades in flight as it may.",
                    ),
                ));
            }
            if self.live_legs(&state) >= config.max_concurrent_legs {
                return Err(self.refused(
                    &mut state,
                    busy("The maker is settling other trades. Retry shortly."),
                ));
            }
            let values = match rfq::check_taker_leg(&self.venue, &open.terms, &accept.leg) {
                Ok(values) => values,
                Err(error) => {
                    state.quotes.remove(&accept.quote_id);
                    self.record(&mut state, &open, rfq::State::Refused, error.code());
                    return Err(
                        self.refused(&mut state, Refusal::new(422, "invalid_leg", error.code()))
                    );
                }
            };
            let nullifiers = values.nullifiers();
            if nullifiers.iter().any(|n| state.busy.contains(n)) {
                state.quotes.remove(&accept.quote_id);
                return Err(self.refused(
                    &mut state,
                    Refusal::new(409, "leg_in_use", "A trade in flight spends these notes."),
                ));
            }
            // First come, first served: the rails and the notes are checked against the trades
            // in flight now, under the same lock that takes them. A taker who comes second keeps
            // the quote, to accept again once a trade ends, or asks for a new one.
            let notes = match self.room(&state, &open.pair, open.sell_shares, open.buy_shares, time)
            {
                Ok(()) if config.paper => Ok(Vec::new()),
                Ok(()) => self.choose_notes(&state, open.pair.buy_position, open.buy_shares),
                Err(refusal) => Err(refusal),
            };
            let Ok(notes) = notes else {
                return Err(self.refused(
                    &mut state,
                    busy("Trades in flight hold what this quote pays. Retry shortly or ask for a new quote."),
                ));
            };
            let mut open = open;
            open.notes = notes;
            // Held for this acceptance: no other may take the quote, the client's slot or the
            // notes while the leg is checked against the chain.
            if let Some(held) = state.quotes.get_mut(&accept.quote_id) {
                held.accepted = true;
                held.notes = open.notes.clone();
            }
            *state.clients.entry(client.clone()).or_default() += 1;
            state.busy.extend(nullifiers);
            (open, values)
        };
        let live = Live {
            open,
            leg: accept.leg,
            client,
            nullifiers: values.nullifiers(),
            root: values.root(),
        };
        if let Err(refusal) = self.check_acceptance(&live, &values).await {
            let mut state = self.lock();
            state.quotes.remove(&accept.quote_id);
            self.release(&mut state, &live);
            self.record(&mut state, &live.open, rfq::State::Refused, refusal.code);
            return Err(self.refused(&mut state, refusal));
        }
        let trade_hash = live.open.quote.trade_hash;
        let mut state = self.lock();
        state.quotes.remove(&accept.quote_id);
        if config.paper {
            self.release(&mut state, &live);
            self.fill(&mut state, &live.open, true);
            self.record(&mut state, &live.open, rfq::State::Refused, "paper_mode");
            return Ok(self.view(&state, trade_hash).expect("recorded"));
        }
        self.record(&mut state, &live.open, rfq::State::Proving, "");
        if let Some(record) = state.trades.get_mut(&trade_hash) {
            record.live = Some(live);
        }
        *state.counters.entry("accepted").or_default() += 1;
        drop(state);
        let desk = self.clone();
        tokio::spawn(async move { desk.trade(trade_hash).await });
        Ok(rfq::Trade {
            trade_hash,
            state: rfq::State::Proving,
            reason: None,
            transaction_hash: None,
            maker_leg: None,
            terms: None,
        })
    }

    /// `GET /relay/rfq/trades/{tradeHash}`.
    pub(crate) fn trade_view(&self, trade_hash: B256) -> Option<rfq::Trade> {
        self.view(&self.lock(), trade_hash)
    }

    fn view(&self, state: &DeskState, trade_hash: B256) -> Option<rfq::Trade> {
        state.trades.get(&trade_hash).map(|r| r.view.clone())
    }

    /// Check the original payout against a fresh executable price and a fresh
    /// network charge. The tolerance can never spend the reserved edge.
    async fn check_price(&self, open: &Open) -> Result<(), Refusal> {
        let config = &self.config;
        let fresh = self
            .chain
            .reference(
                &config.prices,
                open.pair.sell_position,
                open.pair.buy_position,
                open.sell_shares,
            )
            .await
            .map_err(|error| self.unpriced(&error))?;
        let network = self
            .network_shares(open.pair.buy_position, &fresh)
            .await
            .map_err(|error| self.unpriced(&error))?;
        let offer = rfq::offer(fresh.buy_shares, config.spread_bps, network).unwrap_or_default();
        let ceiling =
            rfq::offer(fresh.buy_shares, config.min_edge_bps, network).unwrap_or_default();
        if !rfq::last_look(open.buy_shares, offer, config.last_look_bps)
            || (config.min_edge_bps > 0 && open.buy_shares > ceiling)
        {
            return Err(Refusal::new(
                409,
                "price_moved",
                "The price moved against this quote. Ask for a new one.",
            ));
        }
        Ok(())
    }

    /// The acceptance's checks against the chain: the last look, the leg's nullifiers and root,
    /// and its proof.
    async fn check_acceptance(
        &self,
        live: &Live,
        values: &stark::TransactValues,
    ) -> Result<(), Refusal> {
        let config = &self.config;
        self.check_price(&live.open).await?;
        let unavailable = |_| Refusal::new(503, "chain_unavailable", "The chain did not answer.");
        if self
            .chain
            .spent(live.nullifiers)
            .await
            .map_err(unavailable)?
        {
            return Err(Refusal::new(
                409,
                "inputs_spent",
                "The leg spends notes already spent.",
            ));
        }
        if !self
            .chain
            .root_known(values.root())
            .await
            .map_err(unavailable)?
        {
            return Err(Refusal::new(
                422,
                "unknown_root",
                "The leg is proved against a root the pool does not know.",
            ));
        }
        let (proof, checked, verifier) = (live.leg.proof.clone(), values.clone(), self.verifier);
        let verified = tokio::task::spawn_blocking(move || verifier(&checked, &proof))
            .await
            .map_err(|_| Refusal::new(503, "verifier_unavailable", "Retry shortly."))?;
        if verified.is_err() {
            return Err(Refusal::new(
                422,
                "invalid_proof",
                "The leg's proof does not verify.",
            ));
        }
        if self.time() + config.settle_margin_secs > live.open.terms.deadline {
            return Err(Refusal::new(
                410,
                "deadline_too_close",
                "The trade's deadline leaves too little time to settle.",
            ));
        }
        Ok(())
    }

    /// Saves the expected payment with the maker's proof before submitting the pair.
    async fn trade(self: Arc<Self>, trade_hash: B256) {
        let Some(live) = self
            .lock()
            .trades
            .get(&trade_hash)
            .and_then(|r| r.live.clone())
        else {
            return;
        };
        let open = &live.open;
        let terms = open.terms;
        let outcome: std::result::Result<(ProvedLeg, B256), (&'static str, anyhow::Error)> =
            async {
                let proved = self
                    .wallet
                    .leg(&LegRequest {
                        position: open.pair.buy_position,
                        shares: open.buy_shares,
                        to_precommitment: open.taker_precommitment,
                        trade_hash,
                        adapter: self.venue.adapter,
                        deadline: terms.deadline,
                        notes: open.notes.clone(),
                        taker_root: live.root,
                        receive: ExpectedPayment {
                            position: open.pair.sell_position,
                            shares: open.sell_shares,
                            precommitment: open.quote.maker_precommitment,
                        },
                    })
                    .await
                    .map_err(|e| ("proving_failed", e))?;
                if proved.note != terms.taker_note || proved.receives != terms.maker_note {
                    return Err((
                        "proving_failed",
                        anyhow!("seal returned commitments different from the quote"),
                    ));
                }
                rfq::check_maker_leg(&self.venue, &terms, &proved.leg)
                    .map_err(|e| ("proving_failed", e))?;
                // A proof can take several blocks. Do not start paying for
                // settlement if the edge vanished while proving.
                if self.config.min_edge_bps > 0 {
                    self.check_price(open)
                        .await
                        .map_err(|e| (e.code, anyhow!("maker price changed while proving")))?;
                }
                if self.time() >= terms.deadline {
                    return Err(("expired", anyhow!("The deadline passed while proving")));
                }
                let input = rfq::settle_call(&proved.leg, &live.leg, &terms)
                    .map_err(|e| ("settlement_failed", e))?;
                if self.ledger.is_some() {
                    let desk = self.clone();
                    let (position, shares) = (open.pair.buy_position, open.buy_shares);
                    tokio::task::spawn_blocking(move || desk.reserve(position, shares))
                        .await
                        .map_err(|e| ("limits_unavailable", anyhow!(e)))?
                        .map_err(|e| ("limits_unavailable", e))?;
                }
                {
                    let mut state = self.lock();
                    if let Some(record) = state.trades.get_mut(&trade_hash) {
                        record.view.state = rfq::State::Settling;
                    }
                }
                let hash = self
                    .settler
                    .settle(input.into(), trade_hash, terms.deadline)
                    .await
                    .map_err(|e| {
                        if self.time() > terms.deadline {
                            ("expired", e)
                        } else {
                            ("settlement_failed", e)
                        }
                    })?;
                Ok((proved, hash))
            }
            .await;
        let mut state = self.lock();
        self.release(&mut state, &live);
        state.stale = true;
        let record = state
            .trades
            .get_mut(&trade_hash)
            .expect("a trade in flight is kept");
        match outcome {
            Ok((proved, hash)) => {
                record.view.state = rfq::State::Settled;
                record.view.transaction_hash = Some(hash);
                record.view.maker_leg = Some(proved.leg);
                state.spent.extend(proved.spent);
                *state.counters.entry("received").or_default() += 1;
                self.fill(&mut state, open, false);
                log("rfq trade settled", json!({}));
            }
            Err((reason, _)) => {
                record.view.state = if reason == "expired" {
                    rfq::State::Expired
                } else {
                    rfq::State::Failed
                };
                record.view.reason = Some(reason.into());
                *state.counters.entry(reason).or_default() += 1;
                log("rfq trade failed", json!({"reason":reason}));
            }
        }
        drop(state);
        self.wake.notify_one();
    }

    /// Frees what an acceptance held: its client slot and its leg's nullifiers.
    fn release(&self, state: &mut DeskState, live: &Live) {
        if let Some(count) = state.clients.get_mut(&live.client) {
            *count -= 1;
            if *count == 0 {
                state.clients.remove(&live.client);
            }
        }
        for nullifier in &live.nullifiers {
            state.busy.remove(nullifier);
        }
        if let Some(record) = state.trades.get_mut(&live.open.quote.trade_hash) {
            record.live = None;
        }
    }

    /// Records a trade's state, adding it when new.
    fn record(&self, state: &mut DeskState, open: &Open, at: rfq::State, reason: &str) {
        let trade_hash = open.quote.trade_hash;
        if !state.trades.contains_key(&trade_hash) {
            state.order.push_back(trade_hash);
        }
        let record = state
            .trades
            .entry(trade_hash)
            .or_insert_with(|| TradeRecord {
                view: rfq::Trade {
                    trade_hash,
                    state: at,
                    reason: None,
                    transaction_hash: None,
                    maker_leg: None,
                    terms: Some(open.terms.wire()),
                },
                live: None,
            });
        record.view.state = at;
        record.view.reason = (!reason.is_empty()).then(|| reason.to_owned());
    }

    /// Count refusals by reason without keeping a per-request history.
    fn refused(&self, state: &mut DeskState, refusal: Refusal) -> Refusal {
        *state.counters.entry(refusal.code).or_default() += 1;
        refusal
    }

    fn unpriced(&self, error: &anyhow::Error) -> Refusal {
        let reason = error
            .downcast_ref::<PriceStop>()
            .map_or("price_unavailable", |stop| stop.0);
        let mut state = self.lock();
        *state.counters.entry(reason).or_default() += 1;
        Refusal::new(
            503,
            "price_unavailable",
            "No reliable price now. Retry shortly.",
        )
    }

    /// The network cost a quote paying `position` is charged, in its shares.
    async fn network_shares(&self, position: U256, reference: &Reference) -> Result<U256> {
        let Some(gas) = self.config.gas.as_ref().filter(|g| g.enabled) else {
            return Ok(U256::ZERO);
        };
        let market = self
            .chain
            .gas_market(&self.config.prices, gas, position)
            .await?;
        cost_in_shares(
            gas_cost(gas, &market, U256::from(gas.settle_gas))?,
            reference,
        )
    }

    /// Whether the maker quotes now: not halted, and its inventory known.
    fn available(&self, state: &DeskState, time: u64) -> Result<(), Refusal> {
        if let Some((reason, until)) = &state.payouts.halted
            && (*until == 0 || time < *until)
        {
            return Err(Refusal::new(503, "maker_paused", reason.clone()));
        }
        if state.inventory.is_none() {
            return Err(Refusal::new(
                503,
                "not_ready",
                "The maker is not ready. Retry shortly.",
            ));
        }
        Ok(())
    }

    /// The kill switch, cleared once its pause is over.
    fn halt(&self, state: &mut DeskState, time: u64) -> Option<(String, u64)> {
        if state
            .payouts
            .halted
            .as_ref()
            .is_some_and(|(_, until)| *until != 0 && time >= *until)
        {
            state.payouts.halted = None;
            log("maker resumed", json!({}));
        }
        state.payouts.halted.clone()
    }

    /// The trades that hold inventory: accepted quotes, whose legs are being checked, and trades
    /// in flight. A quote nobody accepted holds nothing.
    fn holding<'a>(&self, state: &'a DeskState) -> impl Iterator<Item = &'a Open> {
        state.quotes.values().filter(|o| o.accepted).chain(
            state
                .trades
                .values()
                .filter_map(|r| r.live.as_ref().map(|l| &l.open)),
        )
    }

    /// Refuses `client` a new quote while it has `maxOpenQuotes` nobody accepted.
    fn open_quotes(&self, state: &DeskState, client: &[u8]) -> Result<(), Refusal> {
        let open = state
            .quotes
            .values()
            .filter(|o| !o.accepted && o.client == client)
            .count();
        if open >= self.config.rails.max_open_quotes {
            return Err(busy(
                "This client has as many open quotes as it may. Retry shortly.",
            ));
        }
        Ok(())
    }

    fn live_legs(&self, state: &DeskState) -> usize {
        // An acceptance already occupies a slot while it waits for the chain checks.
        self.holding(state).count()
    }

    /// Shares of `position` that trades in flight may pay out.
    fn committed(&self, state: &DeskState, position: U256) -> U256 {
        self.holding(state)
            .filter(|o| o.pair.buy_position == position)
            .fold(U256::ZERO, |sum, o| sum.saturating_add(o.buy_shares))
    }

    /// Shares of `position` that trades in flight may pay in.
    fn incoming(&self, state: &DeskState, position: U256) -> U256 {
        self.holding(state)
            .filter(|o| o.pair.sell_position == position)
            .fold(U256::ZERO, |sum, o| sum.saturating_add(o.sell_shares))
    }

    fn window_paid(&self, state: &DeskState, position: U256, time: u64) -> U256 {
        let start = time.saturating_sub(self.config.rails.kill_switch_window_secs);
        state
            .payouts
            .window
            .iter()
            .filter(|(at, p, _)| *at >= start && *p == position)
            .fold(U256::ZERO, |sum, (_, _, shares)| {
                sum.saturating_add(*shares)
            })
    }

    /// The rails a quote must leave room under, after the trades in flight.
    fn room(
        &self,
        state: &DeskState,
        pair: &Pair,
        sell_shares: U256,
        buy_shares: U256,
        time: u64,
    ) -> Result<(), Refusal> {
        let rails = &self.config.rails;
        let inventory = state.inventory.as_ref().expect("checked by available");
        let balance = |p: U256| inventory.balances.get(&p).copied().unwrap_or_default();
        let committed = self.committed(state, pair.buy_position);
        if balance(pair.buy_position) < committed.saturating_add(buy_shares) {
            return Err(Refusal::new(
                422,
                "insufficient_inventory",
                "The maker holds too little to pay this.",
            ));
        }
        let limit = |list: &[Holding], position: U256| {
            list.iter()
                .find(|h| h.position == position)
                .and_then(|h| uint(&h.shares).ok())
        };
        if let Some(max) = limit(&rails.max_position, pair.sell_position)
            && balance(pair.sell_position)
                .saturating_add(self.incoming(state, pair.sell_position))
                .saturating_add(sell_shares)
                > max
        {
            return Err(Refusal::new(
                422,
                "position_limit",
                "The maker holds as much of this position as it may.",
            ));
        }
        let today = if state.payouts.day == time / 86400 {
            state
                .payouts
                .paid_today
                .get(&pair.buy_position)
                .copied()
                .unwrap_or_default()
        } else {
            U256::ZERO
        };
        if let Some(max) = limit(&rails.daily_volume, pair.buy_position)
            && today.saturating_add(committed).saturating_add(buy_shares) > max
        {
            return Err(Refusal::new(
                422,
                "daily_volume",
                "The maker has paid out its daily volume of this position.",
            ));
        }
        if let Some(max) = limit(&rails.max_window_notional, pair.buy_position)
            && self
                .window_paid(state, pair.buy_position, time)
                .saturating_add(committed)
                .saturating_add(buy_shares)
                > max
        {
            return Err(Refusal::new(
                422,
                "window_limit",
                "The maker has paid out as much of this position as it may for now.",
            ));
        }
        Ok(())
    }

    /// The one or two notes of `position` no trade in flight holds that cover `shares` with the
    /// least.
    fn choose_notes(
        &self,
        state: &DeskState,
        position: U256,
        shares: U256,
    ) -> Result<Vec<U256>, Refusal> {
        let inventory = state.inventory.as_ref().expect("checked by available");
        let held: HashSet<U256> = self
            .holding(state)
            .flat_map(|o| o.notes.iter().copied())
            .chain(state.spent.iter().copied())
            .collect();
        let mut free: Vec<&Held> = inventory
            .notes
            .iter()
            .filter(|n| {
                n.position == position
                    && !n.reserved
                    && !n.shares.is_zero()
                    && !held.contains(&n.commitment)
            })
            .collect();
        free.sort_by_key(|n| n.shares);
        smallest_cover(&free, shares).ok_or_else(|| {
            Refusal::new(
                422,
                "insufficient_inventory",
                "No two of the maker's notes cover this.",
            )
        })
    }

    fn charge(&self, state: &mut DeskState, position: U256, shares: U256, time: u64) {
        if state.payouts.day != time / 86400 {
            state.payouts.day = time / 86400;
            state.payouts.paid_today.clear();
        }
        let paid = state.payouts.paid_today.entry(position).or_default();
        *paid = paid.saturating_add(shares);
        let start = time.saturating_sub(self.config.rails.kill_switch_window_secs);
        state.payouts.charge_window(start, time, position, shares);
        let tripped = self
            .config
            .rails
            .max_window_notional
            .iter()
            .find(|h| h.position == position)
            .and_then(|h| uint(&h.shares).ok())
            .is_some_and(|max| self.window_paid(state, position, time) >= max);
        if tripped {
            let until = time + self.config.rails.kill_switch_pause_secs;
            state.payouts.halted = Some(("kill_switch".into(), until));
            log(
                "maker paused",
                json!({"reason":"kill_switch","until":until}),
            );
        }
    }

    /// A failed or unconfirmed submission consumes the same capacity. A failed
    /// write pauses this desk before it can reach the executor.
    fn reserve(&self, position: U256, shares: U256) -> Result<()> {
        let ledger = self.ledger.as_ref().context("Missing maker limits")?;
        let mut state = self.lock();
        let time = self.time();
        ensure!(self.halt(&mut state, time).is_none(), "Maker paused");
        self.charge(&mut state, position, shares, time);
        if let Err(error) = ledger.save(&state.payouts) {
            state.payouts.halted = Some(("limits_unavailable".into(), 0));
            return Err(error);
        }
        Ok(())
    }

    fn fill(&self, state: &mut DeskState, open: &Open, paper: bool) {
        let time = self.time();
        let position = open.pair.buy_position;
        if self.ledger.is_none() {
            self.charge(state, position, open.buy_shares, time);
        }
        if paper && let Some(inventory) = state.inventory.as_mut() {
            let pay = inventory.balances.entry(position).or_default();
            *pay = pay.saturating_sub(open.buy_shares);
            let get = inventory
                .balances
                .entry(open.pair.sell_position)
                .or_default();
            *get = get.saturating_add(open.sell_shares);
        }
        *state
            .counters
            .entry(if paper { "paper_fills" } else { "fills" })
            .or_default() += 1;
    }

    /// Drops quotes past their validity and the oldest finished trades past `maxTrades`.
    fn prune(&self, state: &mut DeskState, time: u64) {
        state
            .quotes
            .retain(|_, open| open.accepted || time <= open.valid_until);
        while state.order.len() > self.max_trades {
            let Some(oldest) = state.order.front().copied() else {
                break;
            };
            if state.trades.get(&oldest).is_some_and(|r| r.live.is_some()) {
                break;
            }
            state.order.pop_front();
            state.trades.remove(&oldest);
        }
    }

    /// Refreshes inventory and makes precommitments ahead. No state lock spans a `seal` call.
    pub(crate) async fn tick(&self) {
        let time = self.time();
        let (read, missing) = {
            let mut state = self.lock();
            self.prune(&mut state, time);
            self.halt(&mut state, time);
            let read = !self.config.paper
                && (state.stale || time >= state.inventory_at + INVENTORY_SECONDS);
            let missing: Vec<U256> = if self.config.paper {
                Vec::new()
            } else {
                self.config
                    .receives()
                    .into_iter()
                    .filter(|p| state.precommitments.get(p).map_or(0, Vec::len) < PRECOMMITMENTS)
                    .collect()
            };
            (read, missing)
        };
        if read {
            let result = self.wallet.balances().await;
            let mut state = self.lock();
            match result {
                Ok(inventory) => {
                    let listed: HashSet<U256> =
                        inventory.notes.iter().map(|n| n.commitment).collect();
                    state.spent.retain(|c| listed.contains(c));
                    state.inventory = Some(inventory);
                    state.inventory_at = self.time();
                    state.inventory_failures = 0;
                    state.stale = false;
                }
                Err(error) => {
                    state.inventory_failures += 1;
                    state.inventory_at = self.time();
                    if state.inventory_failures == 1 {
                        log(
                            "maker inventory unavailable",
                            json!({"reason":format!("{error:#}").chars().take(200).collect::<String>()}),
                        );
                    }
                }
            }
        }
        for position in missing {
            loop {
                if self
                    .lock()
                    .precommitments
                    .get(&position)
                    .map_or(0, Vec::len)
                    >= PRECOMMITMENTS
                {
                    break;
                }
                match self.wallet.precommitment(position).await {
                    Ok(pre) => self
                        .lock()
                        .precommitments
                        .entry(position)
                        .or_default()
                        .push(pre),
                    Err(_) => break,
                }
            }
        }
    }

    /// Only operational fields leave the operator's loopback status server.
    fn public_status(&self) -> Value {
        let state = self.lock();
        json!({
            "id": self.config.id,
            "paper": self.config.paper,
            "state": if state.payouts.halted.is_some() { "paused" } else if state.inventory.is_some() { "quoting" } else { "starting" },
            "adapter": self.venue.adapter,
            "inventoryAt": state.inventory_at,
            "inventoryFailures": state.inventory_failures,
            "openQuotes": state.quotes.len(),
            "liveTrades": self.live_legs(&state),
            "pendingReceipts": 0,
        })
    }

    pub(crate) fn status(&self) -> Value {
        let state = self.lock();
        let inventory: BTreeMap<String, String> = state
            .inventory
            .iter()
            .flat_map(|i| i.balances.iter())
            .map(|(p, s)| (rfq::position_word(*p).to_string(), s.to_string()))
            .collect();
        json!({
            "id": self.config.id,
            "paper": self.config.paper,
            "spreadBps":self.config.spread_bps,
            "minEdgeBps":self.config.min_edge_bps,
            "state": if state.payouts.halted.is_some() { "paused" } else if state.inventory.is_some() { "quoting" } else { "starting" },
            "halted": state.payouts.halted,
            "adapter": self.venue.adapter,
            "inventory": inventory,
            "inventoryAt": state.inventory_at,
            "inventoryFailures": state.inventory_failures,
            "openQuotes": state.quotes.len(),
            "liveTrades": self.live_legs(&state),
            "precommitments": state.precommitments.values().map(Vec::len).sum::<usize>(),
            "pendingReceipts": 0,
            "counters": state.counters,
        })
    }
}

fn busy(message: &str) -> Refusal {
    Refusal::new(429, "busy", message)
}

// ---------------------------------------------------------------------------------------------
// seal, the wallet.

/// What a `seal` command is for, which decides its turn at the one wallet.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Turn {
    /// Proving a leg: runs after the command running now, before any other waiting.
    First,
    /// Runs to the end once no leg waits.
    Whole,
    /// Only refreshes what the maker already holds (an inventory read, precommitments made ahead):
    /// stopped when a leg needs the turn, and run again on a later pass.
    Refresh,
}

/// A refresh stopped so that a leg could run. Not a failure: it runs again on a later pass.
#[derive(Debug)]
pub(crate) struct StoppedForLeg;
impl std::fmt::Display for StoppedForLeg {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("stopped for a leg")
    }
}
impl std::error::Error for StoppedForLeg {}

/// Whose turn it is to run `seal`.
#[derive(Default)]
pub(crate) struct Turns {
    lock: tokio::sync::Mutex<()>,
    /// Legs waiting for the turn or running.
    legs: std::sync::atomic::AtomicUsize,
    /// Signalled when a leg starts waiting and when the last one ends.
    changed: Notify,
}

/// A leg counted in `Turns::legs` until it ends, however it ends.
struct LegTurn<'a>(&'a Turns);
impl Drop for LegTurn<'_> {
    fn drop(&mut self) {
        if self
            .0
            .legs
            .fetch_sub(1, std::sync::atomic::Ordering::SeqCst)
            == 1
        {
            self.0.changed.notify_waiters();
        }
    }
}

impl Turns {
    fn legs(&self) -> usize {
        self.legs.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Resolves once a leg waits for the turn.
    async fn leg_waiting(&self) {
        loop {
            let changed = self.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            if self.legs() > 0 {
                return;
            }
            changed.await;
        }
    }

    /// Runs `job` in its turn: a leg after the command running now, anything else once no leg
    /// waits. A `Refresh` gets a future that resolves when a leg comes for the turn: it must then
    /// end its command (and wait for it to exit, so the wallet is free) and answer
    /// `StoppedForLeg`. Others get one that never resolves.
    // The stop future borrows the turns as long as the job may hold it: the lifetime is named.
    #[allow(clippy::needless_lifetimes)]
    pub(crate) async fn run<'a, T, F>(
        &'a self,
        turn: Turn,
        job: impl FnOnce(std::pin::Pin<Box<dyn Future<Output = ()> + Send + 'a>>) -> F,
    ) -> Result<T>
    where
        F: Future<Output = Result<T>>,
    {
        if turn == Turn::First {
            self.legs.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let _leg = LegTurn(self);
            self.changed.notify_waiters();
            let _turn = self.lock.lock().await;
            return job(Box::pin(std::future::pending())).await;
        }
        let _turn = loop {
            let changed = self.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            if self.legs() == 0 {
                let turn = self.lock.lock().await;
                if self.legs() == 0 {
                    break turn;
                }
                // A leg came while this waited for the lock: it goes first.
                continue;
            }
            changed.await;
        };
        if turn == Turn::Refresh {
            job(Box::pin(self.leg_waiting())).await
        } else {
            job(Box::pin(std::future::pending())).await
        }
    }
}

/// `seal --json --config DEPLOYMENT --db WALLET --key-file KEY`, one command at a time.
#[derive(Clone)]
pub(crate) struct SealCli {
    program: PathBuf,
    args: Vec<String>,
    env: Vec<(String, String)>,
    turns: Arc<Turns>,
}

impl SealCli {
    /// `seal` for the wallet `config` names, with `rpc` as its chain endpoint.
    pub(crate) fn new(config: &MakerConfig, rpc: &str) -> Result<Self> {
        let path = |p: &Option<PathBuf>, name: &str| {
            p.as_ref()
                .map(|p| p.to_string_lossy().into_owned())
                .with_context(|| format!("Set {name} in the maker configuration"))
        };
        let mut env = Vec::new();
        for name in ["PATH", "HOME", "RAYON_NUM_THREADS"] {
            if let Ok(value) = env::var(name) {
                env.push((name.to_owned(), value));
            }
        }
        env.push(("SEAL_RPC_URL".into(), rpc.to_owned()));
        Ok(Self {
            program: config.cli.clone(),
            args: vec![
                "--json".into(),
                "--config".into(),
                path(&config.deployment, "deployment")?,
                "--db".into(),
                path(&config.db, "db")?,
                "--key-file".into(),
                path(&config.key_file, "keyFile")?,
            ],
            env,
            turns: Arc::default(),
        })
    }

    /// Runs `seal --json ... ARGS` in its turn and returns its `data`, or its one-line error.
    pub(crate) async fn run(&self, args: &[String], seconds: u64, turn: Turn) -> Result<Value> {
        // Waiting for another command does not count against this one's time limit.
        self.turns
            .run(turn, |stop| self.execute(args, seconds, stop))
            .await
    }

    /// Runs one `seal` command. When `stop` resolves first, the command is killed and waited for,
    /// so the wallet's lock is free before the next one starts.
    async fn execute(
        &self,
        args: &[String],
        seconds: u64,
        stop: impl Future<Output = ()>,
    ) -> Result<Value> {
        use tokio::io::AsyncReadExt;
        let mut command = Command::new(&self.program);
        command
            .env_clear()
            .envs(self.env.iter().map(|(k, v)| (k, v)))
            .args(&self.args)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        let mut child = command.spawn()?;
        let mut stdout = child.stdout.take().context("seal output")?;
        let mut output = Vec::new();
        let ended = {
            let reading = stdout.read_to_end(&mut output);
            tokio::select! {
                read = reading => {
                    read?;
                    None
                }
                () = stop => Some(StoppedForLeg.into()),
                () = time::sleep(Duration::from_secs(seconds)) => Some(anyhow!("seal timed out")),
            }
        };
        if let Some(error) = ended {
            // Killed and reaped before the turn passes on.
            let _ = child.kill().await;
            return Err(error);
        }
        let status = child.wait().await?;
        let value: Value = serde_json::from_slice(&output).context("seal output")?;
        if status.success() && value["ok"] == true {
            return Ok(value["data"].clone());
        }
        bail!(
            "seal: {}",
            value["error"]["message"]
                .as_str()
                .unwrap_or("failed")
                .chars()
                .take(300)
                .collect::<String>()
        )
    }
}

/// A decimal or `0x` hex `uint256` field of `seal`'s output.
pub(crate) fn field_number(value: &Value, name: &str) -> Result<U256> {
    let text = value[name]
        .as_str()
        .with_context(|| format!("seal returned no {name}"))?;
    match text.strip_prefix("0x") {
        Some(hex) => U256::from_str_radix(hex, 16).ok(),
        None => uint(text).ok(),
    }
    .with_context(|| format!("seal returned an invalid {name}"))
}

fn position_arg(position: U256) -> String {
    rfq::position_word(position).to_string()
}

impl Wallet for SealCli {
    async fn balances(&self) -> Result<Inventory> {
        let data = self.run(&["balance".into()], 300, Turn::Refresh).await?;
        let mut balances = BTreeMap::new();
        for row in data["balances"]
            .as_array()
            .context("seal returned no balances")?
        {
            balances.insert(
                field_number(&row["position"], "id")?,
                field_number(row, "shares")?,
            );
        }
        let mut notes = Vec::new();
        for row in data["notes"].as_array().context("seal returned no notes")? {
            notes.push(Held {
                position: field_number(row, "position")?,
                commitment: field_number(row, "commitment")?,
                shares: field_number(row, "shares")?,
                reserved: row["reserved"] != false,
            });
        }
        Ok(Inventory { balances, notes })
    }
    async fn precommitment(&self, position: U256) -> Result<B256> {
        let data = self
            .run(
                &[
                    "rfq".into(),
                    "precommitment".into(),
                    "--position".into(),
                    position_arg(position),
                ],
                60,
                Turn::Refresh,
            )
            .await?;
        Ok(B256::from(
            field_number(&data, "precommitmentHex")?.to_be_bytes::<32>(),
        ))
    }
    async fn leg(&self, request: &LegRequest) -> Result<ProvedLeg> {
        let mut args: Vec<String> = vec![
            "rfq".into(),
            "leg".into(),
            "--position".into(),
            position_arg(request.position),
            "--shares".into(),
            request.shares.to_string(),
            "--to-precommitment".into(),
            request.to_precommitment.to_string(),
            "--trade-hash".into(),
            request.trade_hash.to_string(),
            "--adapter".into(),
            request.adapter.to_string(),
            "--deadline".into(),
            request.deadline.to_string(),
            "--counterparty-root".into(),
            request.taker_root.to_string(),
            "--receive".into(),
            position_arg(request.receive.position),
            request.receive.shares.to_string(),
            request.receive.precommitment.to_string(),
        ];
        if !request.notes.is_empty() {
            args.push("--notes".into());
            args.push(
                request
                    .notes
                    .iter()
                    .map(U256::to_string)
                    .collect::<Vec<_>>()
                    .join(","),
            );
        }
        let data = self.run(&args, 300, Turn::First).await?;
        let leg: Leg = serde_json::from_value(data["leg"].clone()).context("seal leg")?;
        let spent = data["spent"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default()
            .iter()
            .map(|n| {
                n.as_str()
                    .and_then(|s| uint(s).ok())
                    .context("bad commitment")
            })
            .collect::<Result<_>>()?;
        Ok(ProvedLeg {
            leg,
            note: B256::from(field_number(&data, "note")?.to_be_bytes::<32>()),
            receives: B256::from(field_number(&data, "receives")?.to_be_bytes::<32>()),
            spent,
        })
    }
}

// ---------------------------------------------------------------------------------------------
// The chain.

type ReferenceKey = (String, Address, Address, U256);

pub(crate) struct RpcChain {
    rpc: Rpc,
    http: reqwest::Client,
    chain_id: u64,
    pool: Address,
    config: Config,
    reference_rpc: Option<Rpc>,
    reference_routes: Mutex<HashMap<ReferenceKey, (U256, U256)>>,
}

impl RpcChain {
    pub(crate) fn new(rpc: Rpc, config: &Config) -> Result<Self> {
        Ok(Self {
            rpc,
            http: reqwest::Client::builder()
                .timeout(Duration::from_secs(10))
                .build()?,
            chain_id: config.chain_id,
            pool: config.pool,
            config: config.clone(),
            reference_rpc: None,
            reference_routes: Mutex::new(HashMap::new()),
        })
    }

    async fn latest(&self) -> Result<Head> {
        let block = self
            .rpc
            .request("eth_getBlockByNumber", json!(["latest", false]))
            .await?;
        let timestamp = crate::transport::rpc::number(&block["timestamp"])?;
        ensure!(
            timestamp <= now() + 30
                && now().saturating_sub(timestamp) <= self.config.max_block_age_seconds,
            "Stale maker RPC head"
        );
        Ok(Head {
            number: crate::transport::rpc::number(&block["number"])?,
            timestamp,
            hash: block["hash"]
                .as_str()
                .context("Missing maker block hash")?
                .to_owned(),
            max_fee: U256::ZERO,
            priority: U256::ZERO,
            base_fee: crate::transport::rpc::quantity(&block["baseFeePerGas"]).unwrap_or_default(),
            next_base_fee: U256::ZERO,
        })
    }

    /// The gas price the next block asks: its base fee, from `eth_feeHistory`, and the median tip
    /// recent blocks paid, as the relayer prices its own quotes.
    async fn gas_price(&self, head: &Head) -> Result<U256> {
        use crate::domain::quote;
        let history = self
            .rpc
            .request(
                "eth_feeHistory",
                json!([
                    format!("0x{:x}", quote::FEE_HISTORY_BLOCKS),
                    head.tag(),
                    [quote::TIP_PERCENTILE]
                ]),
            )
            .await?;
        let next = quote::next_base_fee(self.chain_id, head, &history)?;
        let tip = match quote::median_tip(&history)? {
            Some(tip) => tip,
            None => crate::transport::rpc::quantity(
                &self
                    .rpc
                    .request("eth_maxPriorityFeePerGas", json!([]))
                    .await?,
            )?,
        };
        quote::add(next, tip)
    }

    /// A token's USD price, 18 decimals, from its `prices.feeds` entry: Binance with the
    /// `binance` source or no Chainlink feed, else Chainlink. Zero when it cannot be read.
    async fn token_usd(&self, prices: &Prices, token: Address, head: &Head) -> U256 {
        let Some(entry) = prices.feeds.iter().find(|f| f.token == token) else {
            return U256::ZERO;
        };
        match &entry.binance {
            Some(symbol)
                if prices.source == "binance"
                    || (entry.feed.is_zero() && entry.oracle.is_empty()) =>
            {
                self.binance_usdt(symbol).await.unwrap_or_default()
            }
            _ => self
                .oracle_usd(entry, prices.max_age_secs, head)
                .await
                .unwrap_or_default(),
        }
    }

    async fn oracle_usd(
        &self,
        entry: &PriceFeed,
        max_age_seconds: u64,
        head: &Head,
    ) -> Result<U256> {
        if entry.oracle.is_empty() {
            self.rpc
                .price(
                    &[Feed {
                        address: entry.feed,
                        decimals: entry.decimals,
                        max_age_seconds,
                    }],
                    head,
                )
                .await
        } else {
            self.rpc.price(&entry.oracle, head).await
        }
    }

    async fn venue_reference(
        &self,
        prices: &Prices,
        token_in: Address,
        token_out: Address,
        assets: U256,
        probe: U256,
        head: &Head,
    ) -> Result<(U256, U256)> {
        let quoter = prices.quoter.context("No quoter")?;
        let venue = SwapVenue {
            solver: Address::ZERO,
            router: Address::ZERO,
            weth: prices.weth,
        };
        let (venue_in, venue_out) = (venue.pooled(token_in), venue.pooled(token_out));
        let (reference_rpc, reference_head) = match (&self.reference_rpc, prices.reference_block) {
            (Some(rpc), Some(block)) => {
                let value = self
                    .rpc
                    .request(
                        "eth_getBlockByNumber",
                        json!([format!("0x{block:x}"), false]),
                    )
                    .await?;
                let mut reference_head = head.clone();
                reference_head.number = block;
                reference_head.hash = value["hash"]
                    .as_str()
                    .context("No reference block")?
                    .to_owned();
                (rpc, reference_head)
            }
            _ => (&self.rpc, head.clone()),
        };

        // On a fork, the market block is immutable. Reuse an answered price during the
        // fill instead of depending on the archive RPC again after the user has proved.
        let key = self
            .reference_rpc
            .as_ref()
            .zip(prices.reference_block)
            .map(|_| (reference_head.hash.clone(), token_in, token_out, assets));
        if let Some(cached) = key.as_ref().and_then(|key| {
            self.reference_routes
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .get(key)
                .copied()
        }) {
            return Ok(cached);
        }
        let mut routes = Routes::for_quoter(
            &self.config,
            reference_rpc.clone(),
            venue,
            prices.pool_fee,
            Some(quoter),
            &prices.fee_tiers,
            &prices.via,
        );
        let route = routes
            .best_route(token_in, token_out, assets, None, &reference_head)
            .await?
            .ok_or(PriceStop("reference_pool_missing"))?;
        let venue_mid = if venue_in == venue_out {
            probe
        } else {
            let factory = reference_rpc
                .call(quoter, factoryCall {}, &reference_head)
                .await?;
            if let Some(via) = route.via {
                let middle = Self::v3_mid(
                    reference_rpc,
                    factory,
                    venue_in,
                    via.token,
                    route.fee,
                    probe,
                    &reference_head,
                )
                .await?;
                Self::v3_mid(
                    reference_rpc,
                    factory,
                    via.token,
                    venue_out,
                    via.fee,
                    middle,
                    &reference_head,
                )
                .await?
            } else {
                Self::v3_mid(
                    reference_rpc,
                    factory,
                    venue_in,
                    venue_out,
                    route.fee,
                    probe,
                    &reference_head,
                )
                .await?
            }
        };

        let reference = (route.output, venue_mid);
        if let Some(key) = key {
            let mut routes = self
                .reference_routes
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            if routes.len() >= 512 {
                routes.clear();
            }
            routes.insert(key, reference);
        }
        Ok(reference)
    }

    async fn v3_mid(
        rpc: &Rpc,
        factory: Address,
        token_in: Address,
        token_out: Address,
        fee: U24,
        amount: U256,
        head: &Head,
    ) -> Result<U256> {
        let pool = rpc
            .call(
                factory,
                getPoolCall {
                    tokenA: token_in,
                    tokenB: token_out,
                    fee,
                },
                head,
            )
            .await?;
        ensure!(!pool.is_zero(), PriceStop("reference_pool_missing"));
        let sqrt_price = rpc.call(pool, slot0Call {}, head).await?.sqrtPriceX96;
        pool_mid(amount, U256::from(sqrt_price), token_in < token_out)
            .filter(|mid| !mid.is_zero())
            .ok_or_else(|| PriceStop("reference_pool_empty").into())
    }

    /// A token's price in USDT: its Binance symbol's spot price, or exactly 1 for `USDT` itself.
    async fn binance_usdt(&self, symbol: &str) -> Result<U256> {
        if symbol == "USDT" {
            return Ok(U256::from(10).pow(U256::from(18)));
        }
        self.binance(symbol).await
    }

    async fn binance(&self, symbol: &str) -> Result<U256> {
        ensure!(symbol_ok(symbol), "Invalid Binance symbol");
        let value: Value = self
            .http
            .get(format!(
                // Binance's public market-data host: the same API as api.binance.com, open in
                // the regions that one refuses.
                "https://data-api.binance.vision/api/v3/ticker/price?symbol={symbol}"
            ))
            .send()
            .await?
            .json()
            .await?;
        decimal_18(value["price"].as_str().context("No Binance price")?)
    }

    /// A token's decimals: ETH (the zero token) has 18.
    async fn decimals(&self, token: Address, head: &Head) -> Result<u8> {
        if token.is_zero() {
            return Ok(18);
        }
        self.rpc.call(token, decimalsCall {}, head).await
    }

    /// Tokens `shares` of `position` redeem for now.
    async fn assets(&self, position: U256, shares: U256, head: &Head) -> Result<U256> {
        self.rpc
            .call(
                self.pool,
                SealPool::previewRedeemCall {
                    id: position,
                    shares,
                },
                head,
            )
            .await
    }

    /// Shares of `position` that `assets` tokens deposit as now.
    async fn shares(&self, position: U256, assets: U256, head: &Head) -> Result<U256> {
        let (token, mode) = stark::position_parts(position)?;
        self.rpc
            .call(
                self.pool,
                SealPool::previewDepositCall {
                    token,
                    mode: U256::from(mode),
                    amount: assets,
                },
                head,
            )
            .await
    }
}

/// A decimal price such as `3012.55` as an 18-decimal fixed-point integer.
fn decimal_18(text: &str) -> Result<U256> {
    let (whole, fraction) = text.split_once('.').unwrap_or((text, ""));
    ensure!(
        !whole.is_empty()
            && fraction.len() <= 18
            && whole
                .bytes()
                .chain(fraction.bytes())
                .all(|b| b.is_ascii_digit()),
        "Invalid decimal price"
    );
    let padded = format!("{whole}{fraction:0<18}");
    Ok(U256::from_str_radix(
        padded.trim_start_matches('0').max("0"),
        10,
    )?)
}

/// Whether two amounts agree within `bps` of the second.
pub fn agree(a: U256, b: U256, bps: u32) -> bool {
    let difference = if a > b { a - b } else { b - a };
    U512::from(difference) * U512::from(10_000) <= U512::from(b) * U512::from(bps)
}

/// `amount` of a Uniswap V3 pool's input token at the pool's mid price, in its output token:
/// `sqrtPriceX96` squared over 2^192 is token1 per token0. No fee and no price impact.
pub fn pool_mid(amount: U256, sqrt_price_x96: U256, zero_for_one: bool) -> Option<U256> {
    let price = U512::from(sqrt_price_x96) * U512::from(sqrt_price_x96);
    let q192 = U512::from(1) << 192;
    if price.is_zero() {
        return None;
    }
    let out: U512 = if zero_for_one {
        U512::from(amount) * price / q192
    } else {
        U512::from(amount) * q192 / price
    };
    (out <= U512::from(U256::MAX)).then(|| out.to::<U256>())
}

/// The sell amount the venue's and the oracles' mids are compared at: a billion whole tokens of
/// `decimals` places, so neither mid rounds whatever the request's size. `None` past 36 decimals.
pub fn probe_amount(decimals: u8) -> Option<U256> {
    (decimals <= 36).then(|| U256::from(10).pow(U256::from(u64::from(decimals) + 9)))
}

/// `amount` of a token of `dec_in` places at the USD prices `usd_in` and `usd_out` (18 decimals),
/// in a token of `dec_out` places, rounded down. `None` on a zero price or past 256 bits.
pub fn oracle_mid(
    amount: U256,
    usd_in: U256,
    usd_out: U256,
    dec_in: u8,
    dec_out: u8,
) -> Option<U256> {
    if usd_out.is_zero() || dec_in > 77 || dec_out > 77 {
        return None;
    }
    let ten = U512::from(10);
    let numerator = U512::from(amount)
        .checked_mul(U512::from(usd_in))?
        .checked_mul(ten.pow(U512::from(dec_out)))?;
    let denominator = U512::from(usd_out).checked_mul(ten.pow(U512::from(dec_in)))?;
    let out = numerator / denominator;
    (out <= U512::from(U256::MAX)).then(|| out.to::<U256>())
}

fn check_peg(sell: U256, buy: U256, limit: u32) -> Result<()> {
    let dollar = U256::from(1_000_000_000_000_000_000u64);
    ensure!(
        [sell, buy]
            .into_iter()
            .all(|price| agree(price, dollar, limit)),
        PriceStop("stablecoin_off_peg")
    );
    Ok(())
}

/// The check of a reference price: the venue's mid (its pool price) must agree with each oracle's
/// mid within the tolerance. The executable quote is never compared with a mid: its fee and the
/// size's price impact are what a large request costs, not a sign that the price is wrong.
pub fn mids_agree(venue_mid: U256, oracle_mids: &[U256], tolerance_bps: u32) -> Result<()> {
    if oracle_mids
        .iter()
        .any(|mid| mid.is_zero() || !agree(venue_mid, *mid, tolerance_bps))
    {
        return Err(PriceStop("price_disagreement").into());
    }
    Ok(())
}

impl Chain for RpcChain {
    async fn reference(
        &self,
        prices: &Prices,
        sell: U256,
        buy: U256,
        shares: U256,
    ) -> Result<Reference> {
        let head = self.latest().await?;
        let (token_in, _) = stark::position_parts(sell)?;
        let (token_out, _) = stark::position_parts(buy)?;
        let buy_assets = match prices.source.as_str() {
            // Aave shares and idle token units have different scales. Redeem at the same
            // pinned head as the buy preview before applying the test tokens’ 1:1 rate.
            testnet::PARITY => {
                ensure!(self.chain_id == 11155111, "Sepolia parity requires Sepolia");
                self.assets(sell, shares, &head).await?
            }
            "fixed" => {
                let rate = prices
                    .fixed
                    .iter()
                    .find(|r| r.sell_position == sell && r.buy_position == buy)
                    .context("No fixed rate")?;
                let buy_shares = shares * uint(&rate.numerator)? / uint(&rate.denominator)?;
                let buy_assets = self
                    .assets(buy, buy_shares, &head)
                    .await
                    .unwrap_or_default();
                return Ok(Reference {
                    buy_shares,
                    buy_assets,
                });
            }
            "binance" => {
                // Binance spot sets the price: each token's price in USDT, from its own symbol.
                let assets = self.assets(sell, shares, &head).await?;
                let symbol = |token: Address| {
                    prices
                        .feeds
                        .iter()
                        .find(|f| f.token == token)
                        .and_then(|f| f.binance.clone())
                        .ok_or(PriceStop("binance_symbol_missing"))
                };
                let (sym_in, sym_out) = (symbol(token_in)?, symbol(token_out)?);
                let usd_in = self
                    .binance_usdt(&sym_in)
                    .await
                    .map_err(|_| PriceStop("binance_unavailable"))?;
                let usd_out = self
                    .binance_usdt(&sym_out)
                    .await
                    .map_err(|_| PriceStop("binance_unavailable"))?;
                let dec_in = self.decimals(token_in, &head).await?;
                let dec_out = self.decimals(token_out, &head).await?;
                oracle_mid(assets, usd_in, usd_out, dec_in, dec_out)
                    .ok_or(PriceStop("unsupported_decimals"))?
            }
            _ => {
                let assets = self.assets(sell, shares, &head).await?;
                let feed = |token: Address| {
                    prices
                        .feeds
                        .iter()
                        .find(|f| f.token == token)
                        .ok_or(PriceStop("price_feed_missing"))
                };
                let (feed_in, feed_out) = (feed(token_in)?, feed(token_out)?);
                let (usd_in, usd_out) = tokio::try_join!(
                    self.oracle_usd(feed_in, prices.max_age_secs, &head),
                    self.oracle_usd(feed_out, prices.max_age_secs, &head),
                )
                .map_err(|_| PriceStop("stale_price"))?;
                if let Some(limit) = prices.max_peg_deviation_bps {
                    check_peg(usd_in, usd_out, limit)?;
                }
                let dec_in = self.decimals(token_in, &head).await?;
                let dec_out = self.decimals(token_out, &head).await?;
                // The mids are compared at a fixed, large amount, not at the request's size: the
                // check is of prices, and at a small request's size a mid rounds to nothing.
                let probe = probe_amount(dec_in).ok_or(PriceStop("unsupported_decimals"))?;
                let (output, venue_mid) = self
                    .venue_reference(prices, token_in, token_out, assets, probe, &head)
                    .await?;
                let expected = |usd_in: U256, usd_out: U256| {
                    oracle_mid(probe, usd_in, usd_out, dec_in, dec_out).unwrap_or_default()
                };
                let mut mids = vec![expected(usd_in, usd_out)];
                if prices.binance {
                    let (Some(sym_in), Some(sym_out)) = (&feed_in.binance, &feed_out.binance)
                    else {
                        return Err(PriceStop("binance_symbol_missing").into());
                    };
                    let b_in = self
                        .binance_usdt(sym_in)
                        .await
                        .map_err(|_| PriceStop("binance_unavailable"))?;
                    let b_out = self
                        .binance_usdt(sym_out)
                        .await
                        .map_err(|_| PriceStop("binance_unavailable"))?;
                    mids.push(expected(b_in, b_out));
                }
                mids_agree(venue_mid, &mids, prices.tolerance_bps)?;
                output
            }
        };
        Ok(Reference {
            buy_shares: self.shares(buy, buy_assets, &head).await?,
            buy_assets,
        })
    }

    async fn gas_market(
        &self,
        prices: &Prices,
        gas: &GasPricing,
        position: U256,
    ) -> Result<GasMarket> {
        let head = self.latest().await?;
        // An unreadable price is priced at the cap, never at zero.
        let price_wei = self.gas_price(&head).await.ok();
        let eth_usd = match (gas.eth_usd_feed, &gas.eth_binance) {
            (Some(feed), _) if !feed.is_zero() => self
                .rpc
                .price(
                    &[Feed {
                        address: feed,
                        decimals: gas.eth_usd_decimals,
                        max_age_seconds: prices.max_age_secs,
                    }],
                    &head,
                )
                .await
                .unwrap_or_default(),
            (_, Some(symbol)) => self.binance(symbol).await.unwrap_or_default(),
            _ => U256::ZERO,
        };
        let (token, _) = stark::position_parts(position)?;
        Ok(GasMarket {
            price_wei,
            eth_usd,
            token_usd: self.token_usd(prices, token, &head).await,
            token_decimals: self.decimals(token, &head).await?,
        })
    }

    async fn spent(&self, nullifiers: [B256; 2]) -> Result<bool> {
        let head = self.latest().await?;
        for nullifier in nullifiers {
            if self
                .rpc
                .call(self.pool, SealPool::nullifierSpentCall(nullifier), &head)
                .await?
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    async fn root_known(&self, root: B256) -> Result<bool> {
        let head = self.latest().await?;
        if self
            .rpc
            .call(self.pool, SealPool::knownRootCall { root }, &head)
            .await?
        {
            return Ok(true);
        }
        // A proof against the current root commits it as it runs.
        Ok(self
            .rpc
            .call(self.pool, SealPool::currentRootCall {}, &head)
            .await?
            == root)
    }
}

// ---------------------------------------------------------------------------------------------
// The executor.

/// Settles through the relayer's executor (`Direct::sponsor`). Without one (simulate mode), a
/// maker can only run in paper mode.
pub(crate) struct DirectSettler {
    pub(crate) direct: Option<Arc<Direct>>,
    pub(crate) rpc: Rpc,
    pub(crate) adapter: Address,
    pub(crate) calldata: Option<Address>,
}

const RFQ_CALL_BYTES: usize = 120_000;
const RFQ_PAGE_BYTES: usize = 8192;
const RFQ_MAX_PAGES: usize = 16;

impl DirectSettler {
    async fn sponsor_before(&self, to: Address, input: Bytes, deadline: u64) -> Result<B256> {
        let direct = self.direct.as_ref().context("No executor to settle with")?;
        loop {
            ensure!(now() < deadline, "The settlement deadline passed");
            match direct
                .sponsor(Sponsored {
                    to,
                    value: U256::ZERO,
                    input: input.clone(),
                })
                .await
            {
                Ok(hash) => return Ok(hash),
                Err(error)
                    if (error
                        .downcast_ref::<Delay>()
                        .is_some_and(|d| d.0 == "executor_busy")
                        || error.is::<crate::transport::admission::AdmissionError>())
                        && now() + 15 < deadline =>
                {
                    time::sleep(Duration::from_secs(2)).await;
                }
                Err(error) => return Err(error),
            }
        }
    }

    async fn staged(&self, transport: Address, input: &Bytes, deadline: u64) -> Result<Bytes> {
        let prefix_bytes = input.len() - RFQ_CALL_BYTES;
        let (prefix, tail) = input.split_at(prefix_bytes);
        ensure!(
            prefix.len().div_ceil(RFQ_PAGE_BYTES) <= RFQ_MAX_PAGES,
            "RFQ calldata is too large"
        );
        // Check both legs before spending gas to publish any data. The original adapter
        // is permissionless and checks everything again when the transport calls it.
        self.rpc
            .request(
                "eth_call",
                json!([{"to":self.adapter,"data":input}, "latest"]),
            )
            .await?;
        let mut pages = Vec::new();
        for chunk in prefix.chunks(RFQ_PAGE_BYTES) {
            let call = RfqCalldata::publishCall {
                data: Bytes::copy_from_slice(chunk),
            };
            let hash = self
                .sponsor_before(transport, call.abi_encode().into(), deadline)
                .await?;
            let Mined::Succeeded(receipt) =
                self.rpc.mined(hash, deadline.saturating_sub(now())).await
            else {
                bail!("RFQ calldata page was not confirmed");
            };
            let page: B256 = receipt["logs"]
                .as_array()
                .into_iter()
                .flatten()
                .find_map(|log| {
                    let address = log["address"].as_str()?.parse::<Address>().ok()?;
                    let signature = log["topics"][0].as_str()?.parse::<B256>().ok()?;
                    if address != transport
                        || signature != RfqCalldata::PagePublished::SIGNATURE_HASH
                    {
                        return None;
                    }
                    log["topics"][1].as_str()?.parse().ok()
                })
                .context("Missing published RFQ page")?;
            pages.push(Address::from_word(page));
        }
        Ok(RfqCalldata::settleCall {
            pages,
            tail: Bytes::copy_from_slice(tail),
        }
        .abi_encode()
        .into())
    }
}

impl Settler for DirectSettler {
    async fn settle(&self, input: Bytes, trade_hash: B256, deadline: u64) -> Result<B256> {
        let (to, input) = match self.calldata {
            Some(transport) if input.len() > RFQ_CALL_BYTES => {
                (transport, self.staged(transport, &input, deadline).await?)
            }
            _ => (self.adapter, input),
        };
        let hash = self.sponsor_before(to, input, deadline).await?;
        let wait = deadline.saturating_sub(now()) + 60;
        match self.rpc.mined(hash, wait).await {
            Mined::Succeeded(receipt) => {
                let settled = receipt["logs"].as_array().is_some_and(|logs| {
                    logs.iter().any(|log| {
                        log["address"]
                            .as_str()
                            .and_then(|a| a.parse::<Address>().ok())
                            == Some(self.adapter)
                            && log["topics"][0]
                                .as_str()
                                .and_then(|t| t.parse::<B256>().ok())
                                == Some(RfqAdapter::RfqSettled::SIGNATURE_HASH)
                            && log["topics"][1]
                                .as_str()
                                .and_then(|t| t.parse::<B256>().ok())
                                == Some(trade_hash)
                    })
                });
                ensure!(settled, "The settlement emitted no RfqSettled");
                Ok(hash)
            }
            Mined::Reverted(_) => bail!("The settlement reverted"),
            Mined::Unconfirmed => bail!("The settlement is not mined"),
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Hosting.

/// The maker a relayer hosts.
pub(crate) type Hosted = Desk<SealCli, RpcChain, DirectSettler>;

/// `/maker/status` on its loopback address.
pub(crate) fn status_router(desk: Arc<Hosted>) -> Router {
    Router::new()
        .route(
            "/maker/status",
            get(|State(desk): State<Arc<Hosted>>| async move { Json(desk.status()) }),
        )
        .with_state(desk)
}

/// The maker `path` configures, for the relayer `config` describes, settling through `direct`.
pub(crate) fn host(
    path: &Path,
    config: &Config,
    rpc: &Rpc,
    direct: Option<Arc<Direct>>,
) -> Result<Arc<Hosted>> {
    host_config(MakerConfig::load(path)?, config, rpc, direct)
}

/// The hosted maker for `maker`.
pub(crate) fn host_config(
    maker: MakerConfig,
    config: &Config,
    rpc: &Rpc,
    direct: Option<Arc<Direct>>,
) -> Result<Arc<Hosted>> {
    let rfq = config
        .rfq
        .as_ref()
        .context("Set rfq.adapter in the relayer configuration to host a maker")?;
    ensure!(
        maker.paper || direct.is_some(),
        "A live maker settles through the executor: run the relayer with signing"
    );
    ensure!(
        maker.prices.source != testnet::PARITY || config.chain_id == 11155111,
        "Sepolia parity requires Sepolia"
    );
    if config.chain_id == 1 && maker.min_edge_bps > 0 {
        ensure!(
            rfq.calldata.is_none()
                && maker
                    .gas
                    .as_ref()
                    .is_some_and(|gas| gas.enabled && gas.eth_usd_feed.is_some())
                && maker.prices.source == "uniswap"
                && maker.prices.reference_block.is_none(),
            "Ethereum margin checks require single-transaction settlement, live Uniswap pricing and ETH/USD gas pricing"
        );
        for pair in &maker.pairs {
            for position in [pair.sell_position, pair.buy_position] {
                ensure!(
                    config.positions.iter().any(|p| p.id() == position
                        && maker.prices.feeds.iter().any(|feed| feed.token == p.token)),
                    "Every Ethereum maker position must be registered with a price feed"
                );
            }
        }
    }
    let url = maker
        .rpc_url
        .clone()
        .or_else(|| env::var("SEAL_RPC_URL").ok());
    let chain_rpc = match &url {
        Some(url) => Rpc::at(url.clone())?,
        None => rpc.background(),
    };
    let wallet = if maker.paper || url.is_none() {
        ensure!(
            maker.paper,
            "A live maker needs rpcUrl in its configuration or SEAL_RPC_URL for seal"
        );
        SealCli {
            program: maker.cli.clone(),
            args: Vec::new(),
            env: Vec::new(),
            turns: Arc::default(),
        }
    } else {
        SealCli::new(&maker, url.as_deref().unwrap_or_default())?
    };
    let venue = Venue {
        chain_id: config.chain_id,
        pool: config.pool,
        adapter: rfq.adapter,
    };
    let mut chain = RpcChain::new(chain_rpc, config)?;
    chain.reference_rpc = maker
        .prices
        .reference_rpc_url
        .clone()
        .map(Rpc::at)
        .transpose()?;
    Ok(Arc::new(Desk::new(
        maker,
        venue,
        rfq,
        wallet,
        chain,
        DirectSettler {
            direct,
            rpc: rpc.background(),
            adapter: rfq.adapter,
            calldata: rfq.calldata,
        },
    )?))
}

/// Keeps the desk's wallet in shape until `stop`: its inventory and precommitments,
/// with `report` told how it stands. Serves `/maker/status` when configured.
pub(crate) async fn run<W: Wallet, C: Chain, S: Settler>(
    desk: Arc<Desk<W, C, S>>,
    report: impl Fn(Value),
    status: Option<Router>,
    stop: impl Future<Output = ()>,
) {
    let server = match (&desk.config.status, status) {
        (Some(bind), Some(router)) => match tokio::net::TcpListener::bind(bind.as_str()).await {
            Ok(listener) => Some(tokio::spawn(axum::serve(listener, router).into_future())),
            Err(_) => {
                log("maker status unavailable", json!({"status":bind}));
                None
            }
        },
        _ => None,
    };
    log(
        "maker ready",
        json!({"id":desk.config.id,"paper":desk.config.paper,"adapter":desk.venue.adapter,
            "pairs":desk.listing().pairs}),
    );
    tokio::pin!(stop);
    loop {
        desk.tick().await;
        report(desk.public_status());
        tokio::select! {
            () = &mut stop => break,
            () = desk.wake.notified() => {}
            () = time::sleep(Duration::from_secs(5)) => {}
        }
    }
    if let Some(server) = server {
        server.abort();
    }
    log("maker stopped", json!({}));
}

pub(crate) mod testnet;

mod limits;

#[cfg(test)]
mod tests;
