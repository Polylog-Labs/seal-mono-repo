//! The Ethereum and Base treasury: keeps the executor and the filler funded. While the executor holds enough
//! ETH, the tokens it earns accumulate; when it runs low, they become ETH on Uniswap V3 in one
//! transaction, and the reserve tops it up if that was not enough. `domain::treasury` decides what
//! to do; this module reads the chain and sends.
//!
//! Each pass reads balances, plans, and runs the steps one at a time, each waiting for its receipt.
//! Automatic gas wallets reserve their earned fees in the executor journal before broadcast.
//! Executor transactions go through the relayer's engine like every
//! other executor transaction, only while it is idle and has budget to spare for its users.

mod gas_wallet;

use std::{
    collections::{BTreeMap, HashMap},
    env, fs,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::Duration,
};

use alloy::primitives::{Address, B256, Bytes, U256, keccak256, utils::format_units};
use anyhow::{Context as _, Result};
use serde_json::{Value, json};
use tokio::{
    process::Command,
    sync::{mpsc, oneshot},
    task::JoinHandle,
    time,
};

use super::{
    direct::{Direct, Sponsored},
    nonce::Delay,
    solver::{self, Funding, Sweep},
};
use crate::{
    config::{Config, uint},
    domain::treasury::{
        self, Holding, Policy, Reserve, SWAP_DEADLINE_SECONDS, Snapshot, Step, Withdrawal,
        allowanceCall, balanceOfCall, quoteExactInputCall,
    },
    domain::{abi::SealPool, stark::FeeKey},
    storage::journal::{
        earnings::{Credit, Swap},
        private_dir,
    },
    transport::{
        api::Api,
        rpc::{Head, Mined, Rpc, SimulationRevert, now, quantity},
    },
};

/// The private environment entry holding the reserve key.
pub const KEY: &str = "SEAL_RESERVE_PRIVATE_KEY";
/// How long a step's receipt is waited for before the pass ends and the next one looks again.
const RECEIPT_SECONDS: u64 = 180;
/// The wait after a pass that acted, so the next one confirms what changed.
const AGAIN_SECONDS: u64 = 5;
/// A fee-note claim proves several statements; it gets this long before it is stopped.
const CLAIM_SECONDS: u64 = 3600;
/// A fee-note import.
const STATUS_SECONDS: u64 = 600;
/// How often the fee notes are valued between claims.
const FEE_NOTE_VALUE_SECONDS: u64 = 3600;
/// A claim that failed is tried again, when the executor is next low, after this long.
const CLAIM_RETRY_SECONDS: u64 = 600;
/// Free memory a fee-note claim needs while `seal` proves. Its largest proof, combining eight
/// notes, peaks at about 660 MiB; this leaves room for the witness and the rest of the host. A
/// host with less waits, and the notes stay safe in the pool.
const CLAIM_MEMORY_BYTES: u64 = 800 << 20;
/// The fee account's directory, beside the journal.
const FEE_ACCOUNT: &str = "fee-account";

/// The memory Linux says it can give a new program without swapping (`MemAvailable`). `None` on
/// other systems, which are not checked.
pub(crate) fn available_memory() -> Option<u64> {
    meminfo_available(&fs::read_to_string("/proc/meminfo").ok()?)
}

fn meminfo_available(meminfo: &str) -> Option<u64> {
    let kilobytes = meminfo
        .lines()
        .find_map(|line| line.strip_prefix("MemAvailable:"))?
        .trim()
        .strip_suffix("kB")?
        .trim()
        .parse::<u64>()
        .ok()?;
    kilobytes.checked_mul(1024)
}

/// What the treasury needs from the running service.
pub struct Context {
    pub config: Config,
    pub policy: Policy,
    pub direct: Arc<Direct>,
    pub api: Arc<Api>,
    pub reserve: Option<Reserve>,
    /// The reserve's key, handed to `seal fees claim` to pay for fee-note claims.
    pub reserve_key: Option<String>,
    pub filler: Option<Address>,
    pub sweeps: Option<mpsc::Sender<Sweep>>,
    /// The journal file: the fee-note ledger and the fee account live beside it.
    pub journal: PathBuf,
}

struct Treasury {
    context: Context,
    rpc: Rpc,
    /// The last reason logged for each subject, so a reason that repeats every pass is said once.
    said: HashMap<String, &'static str>,
    last_action: Value,
    fee_notes: Value,
    claim_at: u64,
    /// When the fee notes were last valued for `/relay/health`.
    valued_at: u64,
    /// Whether the router's code was found to be SwapRouter02's.
    router_pinned: bool,
}

fn log(event: &'static str, details: Value) {
    super::direct::log(event, details);
}

pub fn start(context: Context) -> Result<JoinHandle<()>> {
    // The service's shared client: the treasury draws on the engine's rate limit.
    let rpc = context.api.rpc.clone();
    if let Some(reserve) = &context.reserve {
        log(
            "treasury_ready",
            json!({"reserve":reserve.address(),"executor":context.config.executor,
                "filler":context.filler,"claimFeeNotes":context.policy.claim_fee_notes}),
        );
    }
    let treasury = Treasury {
        context,
        rpc,
        said: HashMap::new(),
        last_action: Value::Null,
        fee_notes: Value::Null,
        claim_at: 0,
        valued_at: 0,
        router_pinned: false,
    };
    Ok(tokio::spawn(treasury.run()))
}

/// The ETH that WETH released to the router in a swap's receipt: what the executor received.
fn unwrapped(receipt: &Value, weth: Address, router: Address) -> U256 {
    use alloy::sol_types::SolEvent;
    let mut total = U256::ZERO;
    for entry in receipt["logs"].as_array().into_iter().flatten() {
        let address = entry["address"]
            .as_str()
            .and_then(|a| a.parse::<Address>().ok());
        let topics: Vec<B256> = entry["topics"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|topic| topic.as_str()?.parse().ok())
            .collect();
        let data = entry["data"]
            .as_str()
            .and_then(|data| crate::crypto::decode(data).ok())
            .unwrap_or_default();
        if address == Some(weth)
            && topics.first() == Some(&Withdrawal::SIGNATURE_HASH)
            && topics.get(1).map(|topic| Address::from_word(*topic)) == Some(router)
            && let Ok(event) = Withdrawal::decode_raw_log(topics.iter().copied(), &data)
        {
            total += event.wad;
        }
    }
    total
}

fn eth(wei: U256) -> String {
    format_units(wei, 18).unwrap_or_default()
}

impl Treasury {
    async fn run(mut self) {
        loop {
            let steps = match self.pass().await {
                Ok(steps) => {
                    self.said.remove("pass");
                    steps
                }
                Err(error) => {
                    let reason = error.downcast_ref::<Delay>().map_or("unavailable", |d| d.0);
                    self.say("pass", "treasury_waiting", reason, json!({}));
                    0
                }
            };
            let wait = if steps > 0 {
                AGAIN_SECONDS
            } else {
                self.context.policy.poll_seconds
            };
            time::sleep(Duration::from_secs(wait)).await;
        }
    }

    /// Logs `event` for `subject` unless the same reason was the last one said for it.
    fn say(
        &mut self,
        subject: &str,
        event: &'static str,
        reason: &'static str,
        mut details: Value,
    ) {
        if self.said.get(subject) == Some(&reason) {
            return;
        }
        self.said.insert(subject.to_owned(), reason);
        details["reason"] = json!(reason);
        log(event, details);
    }

    fn acted(&mut self, event: &'static str, details: Value) {
        log(event, details.clone());
        self.last_action = json!({"event":event,"at":now(),"details":details});
    }

    /// Logs why `token` was left as it is, once until the reason changes.
    fn skipped(&mut self, token: Address, reason: &'static str) {
        let event = if reason == "reserve_empty" {
            "reserve_empty"
        } else {
            "treasury_swap_skipped"
        };
        let details = json!({"token":token,
            "reserve":self.context.reserve.as_ref().map(Reserve::address)});
        self.say(&format!("{token}"), event, reason, details);
    }

    async fn balance(&self, account: Address) -> Result<U256> {
        quantity(
            &self
                .rpc
                .request("eth_getBalance", json!([account, "pending"]))
                .await?,
        )
    }

    async fn snapshot(&self, head: &Head) -> Result<Snapshot> {
        let config = &self.context.config;
        let policy = &self.context.policy;
        let executor = self.balance(config.executor).await?;
        let reserve = match &self.context.reserve {
            Some(reserve) => Some(self.balance(reserve.address()).await?),
            None => None,
        };
        let filler = match self.context.filler {
            Some(filler) => Some(self.balance(filler).await?),
            None => None,
        };
        let eth_usd = self
            .rpc
            .price(&config.native_usd, head)
            .await
            .map_err(|_| Delay("eth_price_unavailable"))?;
        let mut holdings = Vec::new();
        let mut watched = policy.watched();
        let mut remaining = U256::MAX;
        let earnings = if let Some(wallet) = policy.gas_wallet {
            // Prefer an unwrap, then the direct USDC route. Never treat the executor's
            // unrelated transfers or the solver's working balances as earned fees.
            watched.sort_by_key(|token| {
                if *token == policy.weth {
                    0
                } else if [treasury::BASE_USDC, treasury::ETHEREUM_USDC].contains(token) {
                    1
                } else {
                    2
                }
            });
            remaining = wallet
                .wei(wallet.target_usd, eth_usd)?
                .saturating_sub(executor);
            Some(self.context.direct.view().earnings.available)
        } else {
            None
        };
        for token in watched {
            let owner = config.executor;
            let earned = earnings.as_ref().map_or(U256::MAX, |fees| {
                fees.get(&token).copied().unwrap_or_default()
            });
            if earned.is_zero() {
                continue;
            }
            let mut balance = self
                .rpc
                .call(token, balanceOfCall { owner }, head)
                .await
                .unwrap_or_default()
                .min(earned);
            let earned = balance;
            let price = match policy.tokens.get(&token) {
                Some(entry) => self.rpc.price(&entry.usd, head).await.ok(),
                None => None,
            };
            let mut allowance = U256::ZERO;
            if !balance.is_zero() {
                let spender = policy.router;
                allowance = self
                    .rpc
                    .call(token, allowanceCall { owner, spender }, head)
                    .await?;
            }
            if policy.gas_wallet.is_some() {
                if token == policy.weth {
                    balance =
                        policy.within_allowance(balance.min(remaining), allowance, 18, eth_usd)?;
                    remaining -= balance;
                } else if let Some(entry) = policy.tokens.get(&token) {
                    let Some(price) = price else {
                        holdings.push(Holding {
                            token,
                            balance,
                            ..Default::default()
                        });
                        continue;
                    };
                    let amount =
                        policy.swap_amount(balance, remaining, entry.decimals, price, eth_usd)?;
                    balance = policy.within_allowance(amount, allowance, entry.decimals, price)?;
                }
            }
            // A gas wallet funds the solver's ETH, but never sweeps its ERC-20 balances.
            let filler = match self.context.filler.filter(|_| policy.gas_wallet.is_none()) {
                Some(owner) => self
                    .rpc
                    .call(token, balanceOfCall { owner }, head)
                    .await
                    .unwrap_or_default(),
                None => U256::ZERO,
            };
            let mut holding = Holding {
                token,
                balance,
                earned,
                allowance,
                filler,
                price,
                ..Default::default()
            };
            if let Some(entry) = policy.tokens.get(&token)
                && let Some(price) = holding.price.filter(|_| !balance.is_zero())
            {
                // Legs follow each other through the same pools: quote them together.
                let mut together = U256::ZERO;
                for leg in treasury::legs(balance, entry.decimals, price, policy)? {
                    together += leg;
                    match self.quote(token, together, head).await {
                        Some(quoted) => holding.quotes.push(quoted),
                        None => {
                            holding.quotes.clear();
                            break;
                        }
                    }
                }
            }
            if policy.gas_wallet.is_some()
                && let (Some(entry), Some(price), Some(quoted)) = (
                    policy.tokens.get(&token),
                    holding.price,
                    holding.quotes.last(),
                )
            {
                let oracle = treasury::oracle_wei(balance, entry.decimals, price, eth_usd)?;
                if treasury::min_out(*quoted, oracle, policy)?.is_some() {
                    remaining = remaining.saturating_sub(oracle);
                }
            }
            holdings.push(holding);
        }
        Ok(Snapshot {
            executor,
            reserve,
            filler,
            eth_usd,
            max_fee: head.max_fee,
            holdings,
        })
    }

    /// What QuoterV2 says `amount` of `token` returns in WETH along the token's path, now.
    async fn quote(&self, token: Address, amount: U256, head: &Head) -> Option<U256> {
        use alloy::sol_types::SolCall;
        let policy = &self.context.policy;
        let data = treasury::quote_call(token, &policy.tokens[&token].path, amount);
        let value = self
            .rpc
            .request(
                "eth_call",
                json!([{"to":policy.quoter,"data":data}, head.at()]),
            )
            .await
            .ok()?;
        let bytes = crate::crypto::decode(value.as_str()?).ok()?;
        quoteExactInputCall::abi_decode_returns(&bytes)
            .ok()
            .map(|quoted| quoted.amountOut)
    }

    /// What `/relay/health` shows of the treasury.
    fn report(&self, snapshot: &Snapshot, skipped: &[(Address, &'static str)], steps: usize) {
        let Some(reserve) = &self.context.reserve else {
            return;
        };
        let policy = &self.context.policy;
        let worth = |holding: &Holding, amount: U256| -> Option<String> {
            let (decimals, price) = if holding.token == policy.weth {
                (18, snapshot.eth_usd)
            } else {
                (policy.tokens.get(&holding.token)?.decimals, holding.price?)
            };
            format_units(treasury::usd(amount, decimals, price).ok()?, 18).ok()
        };
        let symbol = |token: Address| {
            policy
                .tokens
                .get(&token)
                .map_or("WETH".to_owned(), |entry| entry.symbol.clone())
        };
        let list = |amount: fn(&Holding) -> U256| {
            snapshot
                .holdings
                .iter()
                .filter(|holding| !amount(holding).is_zero())
                .map(|holding| {
                    json!({"token":holding.token,"symbol":symbol(holding.token),
                        "amount":amount(holding).to_string(),"usd":worth(holding, amount(holding))})
                })
                .collect::<Vec<_>>()
        };
        let floor = policy.floor(snapshot.eth_usd).unwrap_or_default();
        self.context.api.health.treasury(
            reserve.address(),
            json!({
                "lastPassAt": now(),
                "lastPassSteps": steps,
                "executorFloorEth": eth(floor),
                "low": snapshot.executor < floor,
                "pending": list(|holding| holding.balance),
                "filler": list(|holding| holding.filler),
                "skipped": skipped.iter().map(|(token, reason)| json!({"token":token,"reason":reason})).collect::<Vec<_>>(),
                "feeNotes": self.fee_notes,
                "lastAction": self.last_action,
            }),
        );
    }

    /// One pass: the number of transactions that completed.
    async fn pass(&mut self) -> Result<usize> {
        let head = self.rpc.head(&self.context.config).await?;
        if let Some(pending) = self.context.direct.view().earnings.pending {
            self.reconcile(&pending).await?;
        }
        match self.recover_claims().await {
            Ok(()) => {
                self.said.remove("claims");
            }
            // The claim's record stays, so the next pass looks again.
            Err(error) => {
                let reason = error.downcast_ref::<Delay>().map_or("unavailable", |d| d.0);
                self.say("claims", "fee_claims_unrecovered", reason, json!({}));
            }
        }
        let snapshot = self.snapshot(&head).await?;
        let plan = treasury::plan(&snapshot, &self.context.policy)?;
        for (token, reason) in &plan.skipped {
            self.skipped(*token, reason);
        }
        let mut steps = 0;
        for step in &plan.steps {
            match self.step(step, &head, snapshot.eth_usd).await {
                Ok(done) => steps += done,
                // The next step goes on: a batch that cannot be sent still leaves the top-up.
                Err(reason) => {
                    let subject = match step {
                        Step::Sweep { token, .. } => format!("{token}"),
                        _ => format!("{step:?}"),
                    };
                    let event = match (reason, step) {
                        ("reserve_empty", _) => "reserve_empty",
                        (_, Step::ClaimFeeNotes) => "fee_notes_claim_skipped",
                        _ => "treasury_swap_skipped",
                    };
                    self.say(&subject, event, reason, json!({"step":format!("{step:?}")}));
                }
            }
        }
        self.refresh_fee_notes(&head).await;
        log(
            "treasury_pass",
            json!({"steps":steps,"planned":plan.steps.len(),
                "low":snapshot.executor < self.context.policy.floor(snapshot.eth_usd)?,
                "executorBalanceEth":eth(snapshot.executor),
                "reserveBalanceEth":snapshot.reserve.map(eth),"fillerBalanceEth":snapshot.filler.map(eth)}),
        );
        self.report(&snapshot, &plan.skipped, steps);
        Ok(steps)
    }

    /// Whether the executor may convert now: its engine is idle and today's spending is within the
    /// treasury's share of the daily budget.
    fn gate(&self) -> std::result::Result<(), &'static str> {
        let load = self.context.direct.load();
        if load.busy {
            return Err("executor_busy");
        }
        let budget = uint(&self.context.config.daily_budget_wei).map_err(|_| "daily_budget")?;
        let share = budget.saturating_mul(U256::from(self.context.policy.max_budget_share_bps))
            / U256::from(10_000);
        if load.spent_wei >= share {
            return Err("daily_budget");
        }
        Ok(())
    }

    /// Hands an executor call to the engine, which signs it at its next nonce.
    async fn send(&self, to: Address, input: Bytes) -> std::result::Result<B256, &'static str> {
        self.gate()?;
        self.context
            .direct
            .sponsor(Sponsored {
                to,
                value: U256::ZERO,
                input,
            })
            .await
            .map_err(|error| {
                if let Some(delay) = error.downcast_ref::<Delay>() {
                    delay.0
                } else if error.is::<SimulationRevert>() {
                    "simulation_reverted"
                } else {
                    "unavailable"
                }
            })
    }

    async fn receipt(&self, hash: B256) -> std::result::Result<Value, &'static str> {
        match self.rpc.mined(hash, RECEIPT_SECONDS).await {
            Mined::Succeeded(receipt) => Ok(receipt),
            Mined::Reverted(_) => Err("transaction_reverted"),
            Mined::Unconfirmed => Err("transaction_unconfirmed"),
        }
    }

    /// Runs one step to its receipts. The number of transactions that completed.
    async fn step(
        &mut self,
        step: &Step,
        head: &Head,
        eth_usd: U256,
    ) -> std::result::Result<usize, &'static str> {
        let config = self.context.config.clone();
        let policy = self.context.policy.clone();
        match step {
            Step::TopUpExecutor { amount } => self.fund(*amount, head).await,
            Step::TopUpIfLow => {
                let Some(reserve) = &self.context.reserve else {
                    return Ok(0);
                };
                let reserve = reserve.address();
                let head = self.rpc.head(&config).await.map_err(|_| "unavailable")?;
                let executor = self
                    .balance(config.executor)
                    .await
                    .map_err(|_| "unavailable")?;
                let held = self.balance(reserve).await.map_err(|_| "unavailable")?;
                match treasury::top_up(executor, held, head.max_fee, &policy)
                    .map_err(|_| "invalid")?
                {
                    None => Ok(0),
                    Some(amount) if amount.is_zero() => Err("reserve_empty"),
                    Some(amount) => self.fund(amount, &head).await,
                }
            }
            Step::FundFiller => {
                let Some(filler) = self.context.filler else {
                    return Ok(0);
                };
                self.gate()?;
                let (floor, target) = policy.filler_band(eth_usd).map_err(|_| "invalid")?;
                let funding = Funding {
                    floor,
                    target,
                    keep: policy.floor(eth_usd).map_err(|_| "invalid")?,
                };
                let funded =
                    solver::top_up(&config, &self.rpc, &self.context.direct, filler, &funding)
                        .await?;
                if funded {
                    self.last_action =
                        json!({"event":"solver_funded","at":now(),"details":{"filler":filler}});
                }
                Ok(usize::from(funded))
            }
            Step::Sweep { token, amount } => {
                let Some(sweeps) = &self.context.sweeps else {
                    return Err("solver_off");
                };
                let (reply, answer) = oneshot::channel();
                sweeps
                    .try_send(Sweep {
                        token: *token,
                        amount: *amount,
                        reply,
                    })
                    .map_err(|_| "solver_busy")?;
                let hash = match time::timeout(Duration::from_secs(RECEIPT_SECONDS), answer).await {
                    Ok(Ok(Ok(Some(hash)))) => hash,
                    Ok(Ok(Ok(None))) => return Err("sweep_reverted"),
                    Ok(Ok(Err(error))) => {
                        return Err(error.downcast_ref::<Delay>().map_or("unavailable", |d| d.0));
                    }
                    _ => return Err("solver_busy"),
                };
                self.receipt(hash).await?;
                self.acted(
                    "filler_swept",
                    json!({"token":token,"amount":amount.to_string(),
                        "from":self.context.filler,"to":config.executor,"hash":hash}),
                );
                Ok(1)
            }
            Step::ClaimFeeNotes => self.claim(head).await,
            Step::Convert => self.convert().await,
            Step::ColdSweep { token, amount } => {
                let Some(cold) = policy.cold else {
                    return Ok(0);
                };
                self.gate()?;
                // From the executor's own nonces, through the engine: a plain ETH transfer, or a
                // token's `transfer` to the cold wallet.
                let call = match token {
                    None => Sponsored {
                        to: cold,
                        value: *amount,
                        input: Bytes::new(),
                    },
                    Some(token) => Sponsored {
                        to: *token,
                        value: U256::ZERO,
                        input: alloy::sol_types::SolCall::abi_encode(&treasury::transferCall {
                            to: cold,
                            amount: *amount,
                        })
                        .into(),
                    },
                };
                let hash = self.context.direct.sponsor(call).await.map_err(|error| {
                    error.downcast_ref::<Delay>().map_or("unavailable", |d| d.0)
                })?;
                self.receipt(hash).await?;
                self.acted(
                    "cold_swept",
                    json!({"token":token,"amount":amount.to_string(),"to":cold,"hash":hash}),
                );
                Ok(1)
            }
        }
    }

    /// Sends `amount` from the reserve to the executor and waits for it.
    async fn fund(
        &mut self,
        amount: U256,
        head: &Head,
    ) -> std::result::Result<usize, &'static str> {
        let executor = self.context.config.executor;
        let Some(reserve) = &self.context.reserve else {
            return Ok(0);
        };
        // A plain transfer is all the reserve sends. An executor with code, such as an EIP-7702
        // delegation, would run it, so the reserve sends it nothing.
        let code = self
            .rpc
            .request("eth_getCode", json!([executor, "latest"]))
            .await
            .map_err(|_| "unavailable")?;
        if code.as_str() != Some("0x") {
            return Err("executor_has_code");
        }
        let nonce = self
            .rpc
            .request(
                "eth_getTransactionCount",
                json!([reserve.address(), "pending"]),
            )
            .await
            .and_then(|value| crate::transport::rpc::number(&value))
            .map_err(|_| "unavailable")?;
        let (max_fee, priority): (u128, u128) = (
            head.max_fee.try_into().map_err(|_| "gas_price")?,
            head.priority.try_into().map_err(|_| "gas_price")?,
        );
        let (hash, raw) = reserve
            .fund_executor(nonce, amount, max_fee, priority)
            .map_err(|_| "signing_failed")?;
        let address = reserve.address();
        let sent = self
            .rpc
            .request("eth_sendRawTransaction", json!([raw]))
            .await;
        let known = sent.is_ok()
            || self
                .rpc
                .request("eth_getTransactionByHash", json!([hash]))
                .await
                .is_ok_and(|tx| !tx.is_null());
        if !known {
            return Err("broadcast_refused");
        }
        self.receipt(hash).await?;
        self.said.remove("TopUpIfLow");
        self.acted(
            "reserve_topped_up",
            json!({"reserve":address,"executor":executor,
                "amountWei":amount.to_string(),"amountEth":eth(amount),"hash":hash}),
        );
        Ok(1)
    }

    /// Verify both Uniswap deployments before sending any token approval.
    async fn router_pinned(&mut self) -> std::result::Result<(), &'static str> {
        if self.router_pinned {
            return Ok(());
        }
        let (router, quoter) = treasury::code_hashes(self.context.config.chain_id);
        for (address, expected) in [
            (self.context.policy.router, router),
            (self.context.policy.quoter, quoter),
        ] {
            let code = self
                .rpc
                .request("eth_getCode", json!([address, "latest"]))
                .await
                .ok()
                .and_then(|code| crate::crypto::decode(code.as_str()?).ok())
                .ok_or("unavailable")?;
            if keccak256(code) != expected {
                return Err("router_unpinned");
            }
        }
        self.router_pinned = true;
        Ok(())
    }

    /// Re-read balances and quotes, approve the planned inputs, then swap and unwrap atomically.
    async fn convert(&mut self) -> std::result::Result<usize, &'static str> {
        let config = self.context.config.clone();
        let policy = self.context.policy.clone();
        let head = self.rpc.head(&config).await.map_err(|_| "unavailable")?;
        let snapshot = self.snapshot(&head).await.map_err(|_| "unavailable")?;
        if policy.gas_wallet.is_some()
            && (snapshot.executor >= policy.refill_floor(&snapshot).map_err(|_| "invalid")?
                || head.max_fee > uint(&policy.max_fee_per_gas_wei).map_err(|_| "invalid")?
                || self.context.direct.view().earnings.pending.is_some())
        {
            return Ok(0);
        }
        let batch = treasury::batch(&snapshot, &policy).map_err(|_| "invalid")?;
        for (token, reason) in &batch.skipped {
            self.skipped(*token, reason);
        }
        if batch.is_empty() {
            return Ok(0);
        }
        self.gate()?;
        self.router_pinned().await?;
        let deadline = head.timestamp + SWAP_DEADLINE_SECONDS;
        let data = treasury::batch_call(&policy, &batch, config.executor, deadline);
        if policy.gas_wallet.is_some() {
            self.check_swap_budget(&head, &snapshot, &batch, data.len())
                .await?;
        }
        let mut done = 0;
        for (token, amount) in &batch.approvals {
            let hash = self
                .send(*token, treasury::approve(policy.router, *amount))
                .await?;
            let receipt = self.receipt(hash).await?;
            log(
                "treasury_approved",
                json!({"token":token,"spender":policy.router,
                    "amount":if *amount == U256::MAX { "unlimited".to_owned() } else { amount.to_string() },
                    "gasUsed":receipt["gasUsed"],"hash":hash}),
            );
            done += 1;
        }
        let hash = if policy.gas_wallet.is_some() {
            self.gate()?;
            self.context
                .direct
                .swap(
                    Sponsored {
                        to: policy.router,
                        input: data,
                        value: U256::ZERO,
                    },
                    batch.amounts(policy.weth),
                )
                .await
                .map_err(|_| "swap_unavailable")?
        } else {
            self.send(policy.router, data).await?
        };
        let symbol = |token: &Address| {
            policy
                .tokens
                .get(token)
                .map_or("WETH".to_owned(), |entry| entry.symbol.clone())
        };
        let legs: Vec<Value> = batch
            .legs
            .iter()
            .map(|leg| {
                json!({"token":leg.token,"symbol":symbol(&leg.token),
                    "amountIn":leg.amount.to_string(),"minOutWei":leg.min_out.to_string()})
            })
            .collect();
        log(
            "treasury_swap_sent",
            json!({"legs":legs,"pulledWethWei":batch.pull.to_string(),
                "minOutWei":batch.min_total.to_string(),"oracleWei":batch.oracle_wei.to_string(),"hash":hash}),
        );
        let receipt = self.receipt(hash).await?;
        if policy.gas_wallet.is_some() {
            self.context
                .direct
                .resolve_swap(hash, false)
                .await
                .map_err(|_| "journal_unavailable")?;
        }
        let received = unwrapped(&receipt, policy.weth, policy.router);
        for leg in &batch.legs {
            self.said.remove(&format!("{}", leg.token));
        }
        self.said.remove(&format!("{}", Address::ZERO));
        self.acted(
            "treasury_swap_confirmed",
            json!({"legs":legs,"pulledWethWei":batch.pull.to_string(),
                "receivedWei":received.to_string(),"receivedEth":eth(received),
                "oracleWei":batch.oracle_wei.to_string(),"gasUsed":receipt["gasUsed"],"hash":hash}),
        );
        if !batch.pull.is_zero() {
            log(
                "treasury_unwrapped",
                json!({"amountWei":batch.pull.to_string(),"amountEth":eth(batch.pull),"hash":hash}),
            );
        }
        Ok(done + 1)
    }

    /// The fee notes not yet claimed, as `seal` finds them: shares and note count by position.
    /// The rows the relayer recorded (`export-fees`) are imported into the fee account, which
    /// skips those it already holds and reads which are spent from the pool, and a dry run of the
    /// claim says what each position holds. Nothing here proves or sends.
    async fn unclaimed(
        &mut self,
        cli: &Cli,
    ) -> std::result::Result<BTreeMap<U256, (U256, u64)>, String> {
        let key =
            FeeKey::load().map_err(|_| "SEAL_FEE_SPEND_KEY is missing or invalid".to_owned())?;
        let rows = crate::export_fees(&self.context.config, &key)
            .await
            .map_err(|error| error.to_string())?;
        let file = cli.directory.join("fee-notes.json");
        let bytes = serde_json::to_vec(&rows).map_err(|error| error.to_string())?;
        let _ = fs::remove_file(&file);
        crate::storage::journal::private_write(&file, &bytes).map_err(|error| error.to_string())?;
        let file = file.to_string_lossy();
        let import = ["payment", "import", "--role", "fee", file.as_ref()];
        // Once more after a pause: an RPC can refuse one burst of reads.
        let mut imported = cli.run(&import, STATUS_SECONDS).await;
        if imported.is_err() {
            time::sleep(Duration::from_secs(5)).await;
            imported = cli.run(&import, STATUS_SECONDS).await;
        }
        imported?;
        let recipient = format!("{:#x}", self.context.config.executor);
        let planned = cli
            .run(
                &["fees", "claim", "--recipient", &recipient, "--dry-run"],
                STATUS_SECONDS,
            )
            .await?;
        claims(&planned)
    }

    /// Values the fee notes not yet claimed, for `/relay/health`: USD by position.
    async fn value_fee_notes(&mut self, cli: &Cli, head: &Head) -> Vec<(U256, U256, u64)> {
        let unclaimed = match self.unclaimed(cli).await {
            Ok(unclaimed) => unclaimed,
            Err(error) => {
                // Without every note there is no value to report, and no claim to start.
                self.fee_notes = Value::Null;
                self.say(
                    "FeeNotes",
                    "fee_notes_unreadable",
                    "unreadable",
                    json!({"error":error.chars().take(300).collect::<String>()}),
                );
                return Vec::new();
            }
        };
        self.said.remove("FeeNotes");
        let mut values = Vec::new();
        let mut rows = Vec::new();
        let mut total = U256::ZERO;
        for (position, (shares, notes)) in &unclaimed {
            let call = SealPool::previewRedeemCall {
                id: *position,
                shares: *shares,
            };
            let assets = self
                .rpc
                .call(self.context.config.pool, call, head)
                .await
                .ok();
            let value = match assets {
                Some(assets) => self.position_usd(*position, assets, head).await,
                None => None,
            };
            if let Some(value) = value {
                values.push((*position, value, *notes));
                total += value;
            }
            rows.push(json!({"position":B256::from(*position),"notes":notes,"shares":shares.to_string(),
                "assets":assets.map(|a| a.to_string()),"usd":value.map(|v| format_units(v, 18).unwrap_or_default())}));
        }
        self.fee_notes = json!({"checkedAt":now(),"unclaimedUsd":format_units(total, 18).unwrap_or_default(),"positions":rows});
        values
    }

    /// Values the fee notes for `/relay/health` at most hourly, while claims are on: each valuation
    /// runs `seal`, which reads the pool.
    async fn refresh_fee_notes(&mut self, head: &Head) {
        if !self.context.policy.claim_fee_notes || now() < self.valued_at + FEE_NOTE_VALUE_SECONDS {
            return;
        }
        let Some(key) = self.context.reserve_key.clone() else {
            return;
        };
        self.valued_at = now();
        if let Ok(cli) = Cli::new(&self.context, &key) {
            self.value_fee_notes(&cli, head).await;
        }
    }

    /// Claims the positions whose notes are worth `minClaimUsd`, at most every
    /// `claimIntervalHours`: their notes are withdrawn to the executor by `seal fees claim`, the
    /// command line wallet, run as its own program. Proving stays there.
    async fn claim(&mut self, head: &Head) -> std::result::Result<usize, &'static str> {
        let policy = self.context.policy.clone();
        if now() < self.claim_at + policy.claim_interval_hours * 3600 {
            return Ok(0);
        }
        // Whatever ends this attempt, the next one waits: each reads every fee note with `seal`.
        self.retry_claim_later();
        let key = self.context.reserve_key.clone().ok_or("no_reserve")?;
        let cli = Cli::new(&self.context, &key)?;
        self.valued_at = now();
        let values = self.value_fee_notes(&cli, head).await;
        let priced = values.iter().map(|(p, v, _)| (*p, *v)).collect::<Vec<_>>();
        let positions = treasury::claimable(&priced, &policy);
        if positions.is_empty() {
            return Ok(0);
        }
        // Proving on a host without the memory would push the relayer into swap, or be killed.
        if available_memory().is_some_and(|bytes| bytes < CLAIM_MEMORY_BYTES) {
            return Err("low_memory");
        }
        if policy.gas_wallet.is_some() {
            // One position an interval limits claim costs. One that cannot be claimed now does
            // not hold back the others.
            let mut refused = "claim_cost";
            for (position, value, notes) in values {
                if !positions.contains(&position) {
                    continue;
                }
                match self.claim_position(&cli, position, value, notes).await {
                    Ok(0) => {}
                    Ok(steps) => return Ok(steps),
                    Err(reason) => refused = reason,
                }
            }
            return Err(refused);
        }
        self.claim_at = now();
        let mut args = vec![
            "fees".to_owned(),
            "claim".to_owned(),
            "--recipient".to_owned(),
            format!("{:#x}", self.context.config.executor),
        ];
        for position in &positions {
            args.push("--position".into());
            args.push(format!("{:#x}", B256::from(*position)));
        }
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        match cli.run(&args, CLAIM_SECONDS).await {
            Ok(result) => {
                self.said.remove("ClaimFeeNotes");
                self.acted(
                    "fee_notes_claimed",
                    json!({"positions":positions.iter().map(|p| B256::from(*p)).collect::<Vec<_>>(),
                        "recipient":self.context.config.executor,"claims":result["claims"]}),
                );
                Ok(1)
            }
            Err(error) => {
                self.claim_failed(&positions, "claim", error);
                Ok(0)
            }
        }
    }

    /// A failed import or claim is tried again after `CLAIM_RETRY_SECONDS`, not a whole interval.
    fn retry_claim_later(&mut self) {
        let interval = self.context.policy.claim_interval_hours * 3600;
        self.claim_at = (now() + CLAIM_RETRY_SECONDS).saturating_sub(interval);
    }

    fn claim_failed(&mut self, positions: &[U256], stage: &str, error: String) {
        self.retry_claim_later();
        let positions: Vec<B256> = positions.iter().map(|p| B256::from(*p)).collect();
        log(
            "fee_notes_claim_failed",
            json!({"positions":positions,"stage":stage,"error":error,
                "retrySeconds":CLAIM_RETRY_SECONDS}),
        );
    }

    /// USD (1e18 scale) of `assets` of a position's token: ETH's, priced as WETH, for ETH.
    async fn position_usd(&self, position: U256, assets: U256, head: &Head) -> Option<U256> {
        let config = &self.context.config;
        let policy = &self.context.policy;
        let token = solver::position_token(position).ok()?;
        let asset = config.assets.get(&token)?;
        if token.is_zero() || token == policy.weth {
            let price = self.rpc.price(&config.native_usd, head).await.ok()?;
            return treasury::usd(assets, 18, price).ok();
        }
        let (decimals, feeds) = match policy.tokens.get(&asset.underlying) {
            Some(entry) => (entry.decimals, entry.usd.clone()),
            None => (asset.decimals, asset.usd.clone()),
        };
        let price = self.rpc.price(&feeds, head).await.ok()?;
        treasury::usd(assets, decimals, price).ok()
    }
}

/// The deployment `seal` reads for the fee account: this chain's pool, synced from its first
/// block (`treasury.poolFromBlock`, else the run's `deploymentBlock`).
fn deployment_file(config: &Config, policy: &Policy) -> Result<Value> {
    let from = policy
        .pool_from_block
        .or(config.deployment_block)
        .context("no deployment block")?;
    Ok(json!({
        "chainId": config.chain_id,
        "sealPool": {"pool": config.pool, "fromBlock": from},
    }))
}

/// What `seal fees claim --dry-run` says each position holds: shares and note count.
fn claims(planned: &Value) -> std::result::Result<BTreeMap<U256, (U256, u64)>, String> {
    let invalid = || "seal returned an invalid claim plan".to_owned();
    let mut unclaimed = BTreeMap::new();
    for claim in planned["claims"].as_array().ok_or_else(invalid)? {
        let position = claim["position"]
            .as_str()
            .and_then(|text| text.parse::<U256>().ok())
            .ok_or_else(invalid)?;
        let shares = match &claim["shares"] {
            Value::String(text) => text.parse::<U256>().ok(),
            Value::Number(number) => number.as_u64().map(U256::from),
            _ => None,
        }
        .ok_or_else(invalid)?;
        let notes = claim["notes"].as_u64().ok_or_else(invalid)?;
        if !shares.is_zero() {
            unclaimed.insert(position, (shares, notes));
        }
    }
    Ok(unclaimed)
}

/// `seal`, the command line wallet, run as a separate program for the fee account. It gets
/// only what it needs: the RPC, the fee keys and the reserve key that pays for claims.
struct Cli {
    program: PathBuf,
    env: Vec<(String, String)>,
    /// The fee account's private directory.
    directory: PathBuf,
}

impl Cli {
    fn new(context: &Context, reserve_key: &str) -> std::result::Result<Self, &'static str> {
        let program = env::var_os("SEAL_CLI")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("seal-cli/target/release/seal"));
        if !program.is_file() {
            return Err("cli_missing");
        }
        let directory = context
            .journal
            .parent()
            .map(|parent| parent.join(FEE_ACCOUNT))
            .ok_or("no_state_directory")?;
        let deployment = directory.join("deployment.json");
        Self::deployment(&context.config, &context.policy, &directory, &deployment)
            .map_err(|_| "no_state_directory")?;
        let mut env = vec![
            (
                "SEAL_CONFIG".to_owned(),
                deployment.to_string_lossy().into(),
            ),
            (
                "SEAL_DB".to_owned(),
                directory.join("wallet.sqlite3").to_string_lossy().into(),
            ),
            ("SEAL_SENDER_PRIVATE_KEY".to_owned(), reserve_key.to_owned()),
        ];
        for name in [
            "SEAL_RPC_URL",
            "SEAL_FEE_SPEND_KEY",
            "PATH",
            "HOME",
            "RAYON_NUM_THREADS",
        ] {
            if let Ok(value) = env::var(name) {
                env.push((name.to_owned(), value));
            }
        }
        Ok(Self {
            program,
            env,
            directory,
        })
    }

    /// The deployment file `seal` reads: this pool, from its deployment block.
    fn deployment(config: &Config, policy: &Policy, directory: &Path, path: &Path) -> Result<()> {
        private_dir(directory)?;
        let value = deployment_file(config, policy)?;
        let bytes = serde_json::to_vec_pretty(&value)?;
        if fs::read(path).ok().as_deref() != Some(&bytes[..]) {
            let temporary = path.with_extension("tmp");
            let _ = fs::remove_file(&temporary);
            crate::storage::journal::private_write(&temporary, &bytes)?;
            fs::rename(&temporary, path)?;
        }
        Ok(())
    }

    /// Runs `seal --raw-keys --json ARGS` and returns its `data`. Its output never reaches the log:
    /// it can name notes of the fee account.
    /// Like `run_once`, but a failure is `seal`'s own one-line message, which names no secret: it
    /// is what the operator sees in `fee_notes_claim_failed`.
    async fn run(&self, args: &[&str], seconds: u64) -> std::result::Result<Value, String> {
        match self.run_once(args, seconds).await {
            Ok(Ok(data)) => Ok(data),
            Ok(Err(message)) => Err(message.chars().take(300).collect()),
            Err(error) => Err(error.to_string()),
        }
    }

    async fn run_once(
        &self,
        args: &[&str],
        seconds: u64,
    ) -> Result<std::result::Result<Value, String>> {
        let mut command = Command::new(&self.program);
        command
            .env_clear()
            .envs(self.env.iter().map(|(k, v)| (k, v)))
            .arg("--raw-keys")
            .arg("--json")
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        let output = time::timeout(Duration::from_secs(seconds), command.output())
            .await
            .context("seal timed out")??;
        let value: Value = serde_json::from_slice(&output.stdout).context("seal output")?;
        if output.status.success() && value["ok"] == true {
            return Ok(Ok(value["data"].clone()));
        }
        Ok(Err(value["error"]["message"]
            .as_str()
            .unwrap_or("seal failed")
            .to_owned()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloy::sol_types::SolEvent;

    #[test]
    fn a_claim_waits_for_memory_on_a_small_host() {
        let meminfo = "MemTotal:        1004096 kB\nMemFree:          101000 kB\nMemAvailable:     452312 kB\nSwapTotal:             0 kB\n";
        let available = meminfo_available(meminfo).unwrap();
        assert_eq!(available, 452_312 * 1024);
        // A 1 GB host with the relayer running: too little to prove a claim.
        assert!(available < CLAIM_MEMORY_BYTES);
        assert!(meminfo_available("MemAvailable:    1450000 kB\n").unwrap() >= CLAIM_MEMORY_BYTES);
        assert_eq!(meminfo_available("MemTotal: 1004096 kB\n"), None);
        assert_eq!(meminfo_available("MemAvailable: lots\n"), None);
    }

    #[test]
    fn the_received_eth_is_what_weth_released_to_the_router() {
        let weth = Address::with_last_byte(0xee);
        let router = Address::with_last_byte(0x68);
        let wad = |value: u64| format!("0x{:064x}", value);
        let topic = |address: Address| format!("{:#x}", address.into_word());
        let receipt = json!({"logs":[
            {"address":weth,"topics":[format!("{:#x}", Withdrawal::SIGNATURE_HASH), topic(router)],"data":wad(40)},
            // Another contract's event, or WETH released to someone else, is not the executor's.
            {"address":Address::with_last_byte(1),"topics":[format!("{:#x}", Withdrawal::SIGNATURE_HASH), topic(router)],"data":wad(5)},
            {"address":weth,"topics":[format!("{:#x}", Withdrawal::SIGNATURE_HASH), topic(Address::with_last_byte(3))],"data":wad(7)},
            {"address":weth,"topics":[format!("{:#x}", Withdrawal::SIGNATURE_HASH), topic(router)],"data":wad(2)},
        ]});
        assert_eq!(unwrapped(&receipt, weth, router), U256::from(42u64));
    }

    /// `seal` reads the hash-based pool's deployment, from the pool's first block.
    #[test]
    fn the_fee_account_syncs_the_hash_based_pool() {
        let mut config = crate::tests::support::config();
        let mut policy = Policy::default();
        config.deployment_block = Some(7);
        let file = deployment_file(&config, &policy).unwrap();
        assert_eq!(
            file,
            json!({"chainId": config.chain_id, "sealPool": {"pool": config.pool, "fromBlock": 7}})
        );
        policy.pool_from_block = Some(9);
        assert_eq!(
            deployment_file(&config, &policy).unwrap()["sealPool"]["fromBlock"],
            9
        );
        config.deployment_block = None;
        policy.pool_from_block = None;
        assert!(deployment_file(&config, &policy).is_err());
    }

    /// A dry run's claims, by position id; an empty position is left out, and a malformed plan
    /// is an error rather than nothing to claim.
    #[test]
    fn a_dry_run_names_each_positions_unclaimed_shares() {
        let eth = format!("{:#066x}", U256::ZERO);
        let usdc = format!("{:#066x}", U256::from(0xa0b8u64));
        let plan = json!({"recipient":"0x01","dryRun":true,"claims":[
            {"position": eth, "notes": 2, "shares": "1500"},
            {"position": usdc, "notes": 1, "shares": "0"},
        ]});
        assert_eq!(
            claims(&plan).unwrap(),
            BTreeMap::from([(U256::ZERO, (U256::from(1500), 2))])
        );
        assert!(claims(&json!({"claims":[{"position":"0x01","notes":1}]})).is_err());
        assert!(claims(&json!({})).is_err());
    }
}
