//! Single-process execution: one serialized signer, durable local recovery, optional PostgreSQL.

use super::super::{
    config::{Config, uint},
    crypto,
    domain::quote,
    storage::{
        journal::{
            self, Journal, Record,
            earnings::{Amounts, Credit, Earnings, Swap},
        },
        progress::{self, REPORTER, Reporter},
    },
    transport::{
        admission::AdmissionError,
        rpc::{self, Rpc, now},
    },
};
use super::{
    gap, nonce, priority,
    worker::{self, Worker},
};
use alloy::primitives::{self, utils};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, VecDeque},
    future, iter,
    sync::Arc,
    time::Duration,
};
use tokio::{
    sync::{RwLock, mpsc, oneshot},
    task::JoinHandle,
    time,
};

mod batch;
pub(super) use batch::batch_signer;
mod deferred;
#[cfg(test)]
mod gap_tests;
mod rfq;

pub use super::diagnostics::log;

/// `warn` for an event that says something did not happen as intended; `info` otherwise.
pub(super) fn level(event: &str) -> &'static str {
    const WARN: [&str; 12] = [
        "fail",
        "reject",
        "unavailable",
        "delayed",
        "skipped",
        "not applied",
        "cannot",
        "set aside",
        "unconfirmed",
        "solver_off",
        "retry pending",
        "restarting",
    ];
    if WARN.iter().any(|word| event.contains(word)) {
        "warn"
    } else {
        "info"
    }
}

/// Every five minutes: how the relayer's actions ended, by operation.
fn summarize(data: &journal::Data, since: u64) {
    let mut confirmed = BTreeMap::<String, u64>::new();
    let mut failed = BTreeMap::<String, u64>::new();
    let (mut in_flight, mut deferred) = (0u64, 0u64);
    for record in data.records.values() {
        let operation =
            super::diagnostics::operation(record.operation.as_deref().unwrap_or_default())
                .to_owned();
        match record.completed_at {
            Some(at) if at >= since => {
                let counts = if record.state == "confirmed" {
                    &mut confirmed
                } else {
                    &mut failed
                };
                *counts.entry(operation).or_default() += 1;
            }
            Some(_) => {}
            None if record.state == "deferred" => deferred += 1,
            None => in_flight += 1,
        }
    }
    super::diagnostics::flush();
    log(
        "summary",
        json!({"windowSeconds":now().saturating_sub(since),"confirmed":confirmed,"failed":failed,"inFlight":in_flight,"deferred":deferred}),
    );
}

pub(crate) const SUMMARY_SECONDS: u64 = 300;
// The queue owns the priority lease until execution returns, even after HTTP cancellation.
type Queued<T, R> = (T, oneshot::Sender<Result<R>>, Option<std::fs::File>);

pub struct Direct {
    sender: mpsc::Sender<Queued<Value, Value>>,
    sponsored: mpsc::Sender<Queued<ExecutorCall, primitives::B256>>,
    batch: mpsc::Sender<Queued<BatchCommand, BatchSent>>,
    statuses: Arc<RwLock<BTreeMap<String, Value>>>,
    load: Arc<std::sync::Mutex<Load>>,
    view: Arc<std::sync::Mutex<View>>,
    transfers: Transfers,
    /// The batch route's signer (`batch::batch_signer`), while the executor's key is loaded.
    batch_address: Option<primitives::Address>,
}

/// The executor as `/relay/metrics` reports it: its nonces, balance, spending and deferred work,
/// as of the engine's last turn and its last chain reads.
#[derive(Clone, Default)]
pub struct View {
    pub next_nonce: u64,
    pub(crate) earnings: Earnings,
    /// The executor's transaction count at the latest block, as last read.
    pub latest_nonce: Option<u64>,
    /// The newest block seen when `latest_nonce` was first read behind `next_nonce`.
    pub lagging_since: Option<u64>,
    /// The newest block seen at the last nonce read.
    pub block: Option<u64>,
    pub balance_wei: Option<primitives::U256>,
    pub daily_budget_wei: primitives::U256,
    /// What each recent UTC day spent of the daily budget.
    pub spent_wei: BTreeMap<u64, primitives::U256>,
    /// Deferred intents by reason.
    pub deferred: BTreeMap<String, u64>,
}

impl View {
    /// Blocks the latest nonce has been behind `next_nonce`: 0 when it is not.
    pub fn lag_blocks(&self) -> u64 {
        match (self.lagging_since, self.block) {
            (Some(since), Some(block)) => block.saturating_sub(since),
            _ => 0,
        }
    }
    /// The average of the recent days' spending, today included.
    pub fn average_daily_spend_wei(&self) -> f64 {
        if self.spent_wei.is_empty() {
            return 0.0;
        }
        let total: f64 = self
            .spent_wei
            .values()
            .map(|wei| wei.to_string().parse::<f64>().unwrap_or(0.0))
            .sum();
        total / self.spent_wei.len() as f64
    }
    /// A read of the executor's mined nonce at `block`.
    fn observe_nonce(&mut self, latest: u64, block: u64) {
        self.latest_nonce = Some(latest);
        self.block = Some(block);
        if latest < self.next_nonce {
            self.lagging_since.get_or_insert(block);
        } else {
            self.lagging_since = None;
        }
    }
    fn refresh(&mut self, data: &journal::Data) {
        self.next_nonce = data.next_nonce;
        self.earnings = data.earnings.clone().unwrap_or_default();
        if self
            .latest_nonce
            .is_some_and(|latest| latest >= data.next_nonce)
        {
            self.lagging_since = None;
        }
        self.spent_wei = data
            .budgets
            .iter()
            .filter_map(|(day, spent)| Some((day.parse().ok()?, uint(spent).ok()?)))
            .collect();
        self.deferred.clear();
        for record in data.records.values() {
            if record.state == "deferred" && record.completed_at.is_none() {
                let reason =
                    super::diagnostics::reason(record.reason.as_deref().unwrap_or("pending"))
                        .to_owned();
                *self.deferred.entry(reason).or_default() += 1;
            }
        }
    }
}

/// Deferral reasons a new block cannot clear: signing stays paused, today's budgets stay spent,
/// and a balance top-up shows on the periodic balance read. The 15-second tick still revisits
/// these.
const BLOCKED_UNTIL_TICK: [&str; 4] = [
    "signing_paused",
    "daily_budget",
    "root_commit_budget",
    "insufficient_balance",
];
/// How long a root commit sent ahead of an intent's spend may stay unmined before another is sent:
/// five blocks. The executor sends nothing else meanwhile, so a second goes out only once the first
/// was dropped.
const ROOT_COMMIT_RESEND_SECONDS: u64 = 60;
/// How long the notes of a `newRoot` intent whose root a note overtook wait before another
/// `newRoot` spend of them: each costs the relayer a commit no fee pays. The commit that lost the
/// race committed a later root holding those notes, so their owner can prove against it at once.
const ROOT_COOLDOWN_SECONDS: u64 = 3600;

/// What today's root commits that no fee has paid for yet cost, as far as is known
/// (`journal::Charge::wei`): what `rootCommitBudgetWei` bounds.
pub(crate) fn root_commit_spend(data: &journal::Data, day: u64) -> primitives::U256 {
    data.charges
        .values()
        .filter(|charge| charge.root_commit && charge.day == day)
        .filter_map(|charge| uint(&charge.wei).ok())
        .fold(primitives::U256::ZERO, |sum, wei| sum.saturating_add(wei))
}

/// A confirmed candidate consumes its nonce once, even when an earlier fee won.
/// Missing receipt costs leave the last reservation in place.
fn reconcile_signed(budgets: &mut BTreeMap<String, String>, signed: &Value, result: &Value) {
    if let (Some(day), Ok(reserved), Some(fee)) = (
        signed["budgetDay"].as_u64(),
        uint(signed["cost"].as_str().unwrap_or("")),
        result["feeWei"].as_str().and_then(|fee| uint(fee).ok()),
    ) {
        release(budgets, day, reserved, fee);
    }
}

/// Replace this transaction's reservation with its actual receipt cost on the signing day.
pub(crate) fn release(
    budgets: &mut BTreeMap<String, String>,
    day: u64,
    reserved: primitives::U256,
    cost: primitives::U256,
) {
    let key = day.to_string();
    if let Some(spent) = budgets.get(&key).and_then(|spent| uint(spent).ok()) {
        budgets.insert(
            key,
            spent
                .saturating_sub(reserved)
                .saturating_add(cost)
                .to_string(),
        );
    }
}

/// A Base receipt check reads the latest head and can announce another block to
/// its own watcher. Coalesce these updates while a signed transaction is pending
/// so recovery leaves RPC capacity for quotes. Only this select branch waits.
async fn next_block(
    blocks: &mut tokio::sync::watch::Receiver<u64>,
    earliest: time::Instant,
) -> bool {
    if earliest > time::Instant::now() {
        time::sleep_until(earliest).await;
    }
    blocks.changed().await.is_ok()
}

/// The deferred intents worth evaluating again at a new block, soonest deadline first, so a pair
/// quote that settles within minutes never waits behind work that can wait. None while the
/// executor has a transaction unmined: each would only defer again on its nonce.
fn recheck_order(data: &journal::Data) -> VecDeque<String> {
    if Load::of(data).busy {
        return VecDeque::new();
    }
    let mut waiting: Vec<_> = data
        .records
        .iter()
        .filter(|(_, r)| r.state == "deferred" && r.completed_at.is_none() && r.signed.is_none())
        .filter(|(_, r)| {
            r.reason
                .as_deref()
                .is_none_or(|reason| !BLOCKED_UNTIL_TICK.contains(&reason))
        })
        .map(|(id, r)| (r.deadline, id.clone()))
        .collect();
    waiting.sort();
    waiting.into_iter().map(|(_, id)| id).collect()
}

/// What the executor has in hand, as of the engine's last command: whether a transaction of its
/// own is unresolved, what it has spent today against `dailyBudgetWei`, and what root commits no
/// fee has paid for cost today against `rootCommitBudgetWei`.
#[derive(Clone, Copy, Default)]
pub struct Load {
    pub busy: bool,
    pub spent_wei: primitives::U256,
    pub root_commit_wei: primitives::U256,
}
/// The executor's `Load`, shared with the batch route's admission.
pub type SharedLoad = Arc<std::sync::Mutex<Load>>;

impl Load {
    fn of(data: &journal::Data) -> Self {
        let day = now() / 86400;
        Self {
            // The batch route's transaction has its own signer and nonce: it never makes the
            // executor busy.
            busy: data.nonce_repair.is_some()
                || data.rfq_bundle.is_some()
                || data.records.values().any(|record| {
                    record
                        .signed
                        .as_ref()
                        .is_some_and(|signed| signed["nonceConsumed"] != true)
                }),
            spent_wei: data
                .budgets
                .get(&day.to_string())
                .and_then(|spent| uint(spent).ok())
                .unwrap_or_default(),
            root_commit_wei: root_commit_spend(data, day),
        }
    }
}

/// Where a confirmed relayed transfer's envelopes go: the service's transfer archive, once set.
type Transfers = Arc<std::sync::OnceLock<crate::storage::delivery::Store>>;

/// An executor transaction outside the direct intent queue, including RFQ settlements and top-ups.
pub struct Sponsored {
    pub to: primitives::Address,
    pub value: primitives::U256,
    pub input: primitives::Bytes,
}

/// Treasury operations share the executor's single journal writer. Only calls that
/// actually swap tokens reserve credits. Approvals leave the balance untouched.
enum ExecutorCall {
    Send(Sponsored, Option<Amounts>),
    Credit(primitives::B256, Credit),
    Resolve(primitives::B256, bool),
}

/// A transaction of the batch route (`crate::batch`): `authenticateCompact`, `certify` or
/// `settle` on the deployment's `BatchSettlement`, or the pool's `commitRoot`. It is signed by the
/// same serialized engine as every other executor transaction, at the next executable nonce, with
/// the gas limit and fee caps the batch engine checked its fees cover, and saved in the journal
/// (`Data::batch`) before it is broadcast. One is in flight at a time.
#[derive(Clone, Debug)]
pub struct BatchCall {
    pub to: primitives::Address,
    pub input: primitives::Bytes,
    pub gas: u64,
    pub max_fee: primitives::U256,
    pub priority: primitives::U256,
}
/// Gas of the zero-value transfer to itself that cancels a batch transaction.
pub const BATCH_CANCEL_GAS: u64 = 21_000;
/// Where the batch route's transaction is.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BatchSent {
    /// None is in flight.
    Idle,
    Pending {
        hash: primitives::B256,
        signed_at: u64,
        gas: u64,
        max_fee: primitives::U256,
        priority: primitives::U256,
        /// In a block, short of the confirmations policy asks: there is nothing to replace.
        confirming: bool,
    },
    /// Mined with the confirmations policy asks, by this hash, or its nonce taken by another
    /// transaction (`success` false, no gas, a zero `input`). `input` is the keccak of the mined
    /// transaction's calldata, so a cancel or a stale record is never taken for a step; `fee_wei`
    /// what it cost (gas used at its effective price).
    Mined {
        hash: primitives::B256,
        success: bool,
        gas_used: u64,
        logs: Vec<Value>,
        input: primitives::B256,
        fee_wei: primitives::U256,
    },
}
pub enum BatchCommand {
    Send(BatchCall),
    /// Replaces the pending transaction with these caps, each at least 12.5% higher.
    Bump {
        max_fee: primitives::U256,
        priority: primitives::U256,
    },
    /// Replaces the pending transaction with a zero-value transfer to the executor itself at the
    /// same nonce, with these caps, each at least 12.5% higher: it frees the nonce of a batch
    /// transaction that can no longer help.
    Cancel {
        max_fee: primitives::U256,
        priority: primitives::U256,
    },
    Poll,
    /// Forgets a mined transaction, so the next can be sent.
    Finish(primitives::B256),
    /// What settled slots leave: their fee notes, by commitment (`FeeKey::ledger_row`s), which
    /// join the fee ledger, their memos (hex) by slot, which the memo store keeps, and the root
    /// commits sent for them, which their fees paid for: those no longer count toward
    /// `rootCommitBudgetWei`.
    Settled {
        fee_notes: Vec<(String, String)>,
        token_fees: Vec<(primitives::B256, Credit)>,
        memos: Vec<(String, String)>,
        root_commits: Vec<primitives::B256>,
    },
}

/// A sponsored call's fee cap, as a multiple of the current one. Base fee is all that is paid, so
/// headroom costs nothing and keeps a call that has no fee replacement from stalling the executor.
pub(crate) fn sponsored_fee_cap(head: &rpc::Head, cap: primitives::U256) -> primitives::U256 {
    head.max_fee
        .saturating_mul(primitives::U256::from(3))
        .min(cap)
}

impl Direct {
    /// How this relayer's requests ended since `since`, from the statuses it serves.
    pub async fn outcomes(&self, since: u64) -> crate::transport::health::Outcomes {
        let mut outcomes = crate::transport::health::Outcomes::default();
        for status in self.statuses.read().await.values() {
            outcomes.add(status, since);
        }
        outcomes
    }
    pub fn start(worker: Worker, journal: Journal) -> (Arc<Self>, JoinHandle<()>) {
        let (sender, mut receiver) = mpsc::channel::<Queued<Value, Value>>(32);
        let (sponsored, mut sponsored_calls) = mpsc::channel(8);
        let (batch, mut batch_commands) = mpsc::channel(8);
        let statuses = Arc::new(RwLock::new(
            journal
                .data
                .records
                .iter()
                .map(|(id, r)| (id.clone(), journal::status(Some(r))))
                .collect(),
        ));
        let load = Arc::new(std::sync::Mutex::new(Load::of(&journal.data)));
        let view = Arc::new(std::sync::Mutex::new(View {
            daily_budget_wei: uint(&worker.config.daily_budget_wei).unwrap_or_default(),
            ..View::default()
        }));
        view.lock().unwrap().refresh(&journal.data);
        let transfers = Transfers::default();
        let batch_address = worker
            .signer
            .as_ref()
            .filter(|signer| signer.address() == worker.config.executor)
            .and_then(|signer| batch::batch_signer(signer).ok())
            .map(|signer| alloy::signers::Signer::address(&signer));
        let service = Arc::new(Self {
            batch_address,
            sender,
            sponsored,
            batch,
            statuses: statuses.clone(),
            load: load.clone(),
            view: view.clone(),
            transfers: transfers.clone(),
        });
        // Every confirmed fee note, still encrypted to the fee viewing key, also goes to a file
        // beside the journal that `seal payment import --role fee` reads.
        let ledger = journal::fee_ledger(journal.path());
        let mut recorded = journal::ledger_commitments(&ledger).unwrap_or_default();
        let task = tokio::spawn(async move {
            let mut engine = Engine {
                worker,
                journal,
                statuses,
                database_ready: false,
                sponsored: None,
                batch_topped_up_at: None,
                root_cooldowns: Default::default(),
                transfers,
            };
            let mut tick = time::interval(Duration::from_secs(15));
            tick.set_missed_tick_behavior(time::MissedTickBehavior::Skip);
            let mut balance_at = 0;
            let mut summary_at = now();
            let mut last_retry = String::new();
            let mut last_gap_error = None;
            let mut deferred_scan = deferred::Scan::new(time::Instant::now());
            // Every new block wakes the engine: deferred work is evaluated again at once rather
            // than at the next tick, one intent per turn so submissions are still served between.
            let mut blocks = engine.worker.rpc.blocks();
            let mut watching = true;
            let mut next_check = time::Instant::now();
            let mut recheck = VecDeque::new();
            for (id, record) in engine
                .journal
                .data
                .records
                .iter()
                .filter(|(_, r)| r.signed.is_some())
                .take(16)
            {
                let signed = record.signed.as_ref().unwrap();
                log(
                    "saved transaction recovery",
                    json!({"intent":id,"nonce":signed["nonce"],"transactionHash":record.hash,"state":record.state,"reason":record.reason,"recoveryReason":signed["recoveryReason"]}),
                );
            }
            record_fee_notes(&engine, &ledger, &mut recorded);
            loop {
                // Only fresh work waits. Keep polling blocks, receipts, signed replacements
                // and cancellations while the production queues drain.
                let waiting = priority::waiting();
                tokio::select! {
                    _ = time::sleep(Duration::from_millis(75)), if waiting => continue,
                    command = receiver.recv(), if !waiting => {
                        let Some((request, response, _lease)) = command else { break };
                        let id = request["quote"]["id"].as_str().and_then(|s| journal::id(s).ok());
                        let result = engine.submit(request).await;
                        if result.is_err() && let Some(id) = id && !engine.journal.data.records.contains_key(&id) {
                            engine.statuses.write().await.remove(&id);
                        }
                        if let Err(error) = &result {
                            let error = error.downcast_ref::<AdmissionError>().unwrap_or(&AdmissionError::Unavailable);
                            let rejected = matches!(error, AdmissionError::Invalid | AdmissionError::DepositListed | AdmissionError::Conflict | AdmissionError::InputsReserved | AdmissionError::SimulationFailed(_));
                            let action = match error {
                                AdmissionError::InputsReserved => "resume the earlier signed intent",
                                AdmissionError::Conflict => "retry the original saved request",
                                _ if rejected => "review and submit a new intent",
                                _ => "retry saved request",
                            };
                            log(if rejected { "intent rejected" } else { "intent unavailable" }, json!({"reason":error.to_string(),"action":action}));
                        }
                        engine.publish().await;
                        let _ = response.send(result);
                    }
                    call = sponsored_calls.recv(), if !waiting => {
                        let Some((call, response, _lease)) = call else { break };
                        let result = engine.execute(call).await;
                        view.lock().unwrap().refresh(&engine.journal.data);
                        let _ = response.send(result);
                    }
                    command = batch_commands.recv() => {
                        let Some((command, response, _lease)) = command else { break };
                        let _ = response.send(engine.batch(command).await);
                    }
                    _ = tick.tick() => {
                        deferred_scan.start_if_due(time::Instant::now());
                        let latest = engine.latest_nonce(&view).await;
                        let (ids, cursor) = recovery_order(&engine.journal.data.records, &last_retry, latest);
                        last_retry = cursor;
                        for id in ids {
                            engine.advance_saved(&id, true).await;
                        }
                        engine.follow_ups().await;
                        engine.reconcile_charges().await;
                        match engine.recover_gap().await {
                            Ok(()) => last_gap_error = None,
                            Err(error) => {
                                let (reason, method) = gap_delay(&error);
                                if last_gap_error.as_ref() != Some(&reason) {
                                    let mut details = json!({"reason":reason,"nextNonce":engine.journal.data.next_nonce});
                                    if let Some(method) = method {
                                        // The RPC failed: the gap itself may be fine.
                                        details["cause"] = json!("rpc");
                                        details["rpcMethod"] = json!(method);
                                    }
                                    log("nonce gap repair delayed", details);
                                    last_gap_error = Some(reason);
                                }
                            }
                        }
                        if now().saturating_sub(summary_at) >= SUMMARY_SECONDS {
                            summarize(&engine.journal.data, summary_at);
                            summary_at = now();
                        }
                        if now().saturating_sub(balance_at) >= 60 {
                            let (balance, latest) = report_balance(&engine.worker.config, &engine.worker.rpc, &engine.journal.data).await;
                            let block = *engine.worker.rpc.blocks().borrow();
                            let mut view = view.lock().unwrap();
                            if balance.is_some() {
                                view.balance_wei = balance;
                            }
                            if let Some(latest) = latest {
                                view.observe_nonce(latest, block);
                            }
                            balance_at = now();
                        }
                        let mut next = engine.journal.data.clone();
                        next.budgets.retain(|day, _| day.parse::<u64>().is_ok_and(|d| d >= (now()/86400).saturating_sub(7)));
                        if (next.records.len() != engine.journal.data.records.len() || next.budgets.len() != engine.journal.data.budgets.len()) && engine.journal.commit(next).is_err() {
                            log("recovery storage unavailable", json!({}));
                        }
                    }
                    _ = future::ready(()), if !waiting && deferred_scan.active() => {
                        deferred_scan.step(&mut engine).await;
                    }
                    changed = next_block(&mut blocks, next_check), if watching => {
                        // The client outlives the engine, so this ends only with the service.
                        watching = changed;
                        if watching {
                            recheck = engine.on_block(&view).await;
                            if engine.worker.config.chain_id == 8453
                                && engine.journal.data.records.values().any(|r| r.signed.is_some())
                            {
                                next_check = time::Instant::now() + Duration::from_secs(2);
                            }
                        }
                    }
                    _ = future::ready(()), if !waiting && !recheck.is_empty() => {
                        let id = recheck.pop_front().unwrap();
                        engine.advance_saved(&id, true).await;
                        // A signed intent holds the next nonce: the others would defer on it.
                        if Load::of(&engine.journal.data).busy {
                            recheck.clear();
                        }
                    }
                }
                engine.publish().await;
                *load.lock().unwrap() = Load::of(&engine.journal.data);
                view.lock().unwrap().refresh(&engine.journal.data);
                record_fee_notes(&engine, &ledger, &mut recorded);
            }
        });
        (service, task)
    }
    pub async fn submit(&self, request: Value) -> Result<Value> {
        let (sender, receiver) = oneshot::channel();
        let lease = priority::enter();
        let permit = self
            .sender
            .try_reserve()
            .map_err(|_| anyhow::anyhow!(AdmissionError::Capacity))?;
        let id = journal::id(
            request["quote"]["id"]
                .as_str()
                .ok_or(AdmissionError::Invalid)?,
        )?;
        {
            let mut statuses = self.statuses.write().await;
            statuses.entry(id).or_insert_with(|| {
                let mut p = progress::Progress::default();
                p.advance("received", None, None);
                json!({"state":"unknown", "progress":p})
            });
        }
        permit.send((request, sender, lease));
        // The worker owns this work. HTTP cancellation must never cancel persistence after signing.
        receiver.await?
    }
    /// Signs and broadcasts a sponsored call at the executor's next nonce. Fails with
    /// `nonce::Delay("executor_busy")` while another executor transaction is unmined.
    pub async fn sponsor(&self, call: Sponsored) -> Result<primitives::B256> {
        self.executor_call(ExecutorCall::Send(call, None)).await
    }

    pub(super) async fn swap(&self, call: Sponsored, amounts: Amounts) -> Result<primitives::B256> {
        self.executor_call(ExecutorCall::Send(call, Some(amounts)))
            .await
    }

    pub(super) async fn credit(&self, hash: primitives::B256, credit: Credit) -> Result<()> {
        self.executor_call(ExecutorCall::Credit(hash, credit))
            .await?;
        Ok(())
    }

    pub(super) async fn resolve_swap(&self, hash: primitives::B256, reverted: bool) -> Result<()> {
        self.executor_call(ExecutorCall::Resolve(hash, reverted))
            .await?;
        Ok(())
    }

    async fn executor_call(&self, call: ExecutorCall) -> Result<primitives::B256> {
        let (sender, receiver) = oneshot::channel();
        let lease = if matches!(call, ExecutorCall::Send(_, _)) {
            priority::enter()
        } else {
            None
        };
        self.sponsored
            .try_send((call, sender, lease))
            .map_err(|_| anyhow::anyhow!(AdmissionError::Capacity))?;
        receiver.await?
    }
    /// One command of the batch route's transaction (`BatchCommand`). Sending fails with a
    /// `nonce::Delay` while the executor has another transaction unmined or a limit stops it.
    pub async fn batch(&self, command: BatchCommand) -> Result<BatchSent> {
        let (sender, receiver) = oneshot::channel();
        let lease = match command {
            BatchCommand::Send(_) => priority::enter(),
            _ => None,
        };
        self.batch
            .try_send((command, sender, lease))
            .map_err(|_| anyhow::anyhow!(AdmissionError::Capacity))?;
        receiver.await?
    }
    /// The address the batch route's transactions are sent from.
    pub fn batch_address(&self) -> Option<primitives::Address> {
        self.batch_address
    }
    /// The executor's state as of the engine's last command.
    pub fn load(&self) -> Load {
        *self.load.lock().unwrap()
    }
    /// `load`, as a handle that follows each command.
    pub fn shared_load(&self) -> SharedLoad {
        self.load.clone()
    }
    /// The executor as `/relay/metrics` reports it.
    pub fn view(&self) -> View {
        self.view.lock().unwrap().clone()
    }
    /// Submissions waiting for the engine, and how many its queue holds.
    pub fn queue(&self) -> (usize, usize) {
        let capacity = self.sender.max_capacity();
        (capacity - self.sender.capacity(), capacity)
    }
    /// Keeps the envelopes of each relayed transfer in `store` once the transfer is confirmed, so
    /// its sender uploads nothing.
    pub fn keep_transfers(&self, store: crate::storage::delivery::Store) {
        let _ = self.transfers.set(store);
    }
    pub async fn status(&self, capability: &str) -> Result<Value> {
        Ok(self
            .statuses
            .read()
            .await
            .get(&journal::id(capability)?)
            .cloned()
            .unwrap_or(json!({"state":"unknown"})))
    }
}

/// Appends fee notes the journal holds and the ledger does not. A failure is retried with the
/// next command; the journal keeps every note regardless.
fn record_fee_notes(
    engine: &Engine,
    ledger: &std::path::Path,
    recorded: &mut std::collections::BTreeSet<String>,
) {
    let config = &engine.worker.config;
    let new: Vec<_> = engine
        .journal
        .data
        .fee_notes
        .iter()
        .filter(|(commitment, _)| !recorded.contains(*commitment))
        .collect();
    if new.is_empty() {
        return;
    }
    match journal::append_ledger(ledger, config.chain_id, config.pool, &new) {
        Ok(()) => recorded.extend(new.into_iter().map(|(commitment, _)| commitment.clone())),
        Err(_) => log("fee note ledger unavailable", json!({})),
    }
}

/// Why a nonce gap repair waits: its own reason, else the RPC failure behind it and the method
/// that failed, else `nonce_repair_unavailable`.
fn gap_delay(error: &anyhow::Error) -> (String, Option<String>) {
    if let Some(delay) = error.downcast_ref::<nonce::Delay>() {
        return (delay.to_string(), None);
    }
    match rpc::rpc_cause(error) {
        Some((cause, method)) => (cause, Some(method)),
        None => ("nonce_repair_unavailable".into(), None),
    }
}

pub(crate) fn request_digest(request: &Value) -> Result<String> {
    // PostgreSQL JSONB does not preserve object key order. Bind every value and
    // ciphertext byte while allowing the exact saved request to survive a scan.
    let mut canonical = request.clone();
    canonical.sort_all_objects();
    Ok(hex::encode(Sha256::digest(serde_json::to_vec(&canonical)?)))
}

/// A mined Base nonce with an observed receipt or an expired request still needs
/// finality. The regular recovery tick checks it until then. Keep the fast check
/// for a first receipt and whenever the nonce becomes pending again after a reorg.
fn check_on_block(chain_id: u64, record: &Record, latest: u64) -> bool {
    let Some(signed) = &record.signed else {
        return false;
    };
    chain_id != 8453
        || signed["nonce"].as_u64().is_none_or(|n| n >= latest)
        || (record.completed_at.is_none()
            && record
                .progress
                .as_ref()
                .is_none_or(|p| p.stage != "confirming"))
}

fn recovery_order(
    records: &BTreeMap<String, Record>,
    last: &str,
    latest: Option<u64>,
) -> (Vec<String>, String) {
    let signed: Vec<_> = records
        .iter()
        .filter_map(|(id, r)| {
            if r.signed.as_ref()?["nonceConsumed"] == true {
                return None;
            }
            r.signed.as_ref()?["nonce"]
                .as_u64()
                .map(|nonce| (nonce, id))
        })
        .collect();
    let priority = signed
        .iter()
        .filter(|(nonce, _)| latest.is_none_or(|head| *nonce >= head))
        .min()
        .or_else(|| signed.iter().min())
        .map(|(_, id)| *id);
    let pending: Vec<_> = records
        .iter()
        .filter(|(id, r)| r.needs_recovery() && Some(*id) != priority)
        .map(|(id, _)| id)
        .collect();
    let fair = pending
        .iter()
        .find(|id| id.as_str() > last)
        .or(pending.first())
        .copied();
    (
        priority.into_iter().chain(fair).cloned().collect(),
        fair.map(|id| id.to_owned())
            .unwrap_or_else(|| last.to_owned()),
    )
}

/// Logs the executor's balance and nonces. Returns the balance and mined nonce it read.
async fn report_balance(
    config: &Config,
    rpc: &Rpc,
    journal: &journal::Data,
) -> (Option<primitives::U256>, Option<u64>) {
    let rpc = &rpc.background();
    let (balance, latest, pending) = tokio::join!(
        rpc.request("eth_getBalance", json!([config.executor, "pending"])),
        rpc.request(
            "eth_getTransactionCount",
            json!([config.executor, "latest"])
        ),
        rpc.request(
            "eth_getTransactionCount",
            json!([config.executor, "pending"])
        ),
    );
    let latest = latest.and_then(|v| rpc::number(&v)).ok();
    let pending = pending.and_then(|v| rpc::number(&v)).ok();
    let unresolved = journal
        .records
        .values()
        .filter(|r| {
            r.signed
                .as_ref()
                .is_some_and(|s| s["nonceConsumed"] != true)
        })
        .count();
    let balance = balance.and_then(|v| rpc::quantity(&v));
    match &balance {
        Ok(value) => log(
            "wallet balance",
            json!({"executor":config.executor,"chainId":config.chain_id,"balanceWei":value.to_string(),"balanceEth":utils::format_units(*value,18).unwrap_or_default(),"fundingRequired":value.is_zero(),"latestNonce":latest,"pendingNonce":pending,"nextNonce":journal.next_nonce,"unresolvedSigned":unresolved,"repairNonce":journal.nonce_repair.as_ref().map(|s| &s["nonce"])}),
        ),
        Err(_) => log(
            "wallet balance unavailable",
            json!({"executor":config.executor,"chainId":config.chain_id}),
        ),
    }
    (balance.ok(), latest)
}
struct Engine {
    worker: Worker,
    journal: Journal,
    statuses: Arc<RwLock<BTreeMap<String, Value>>>,
    database_ready: bool,
    /// The nonce and send time of the last sponsored call.
    sponsored: Option<(u64, u64)>,
    /// When the executor last topped up the batch signer (`batch::top_up`).
    batch_topped_up_at: Option<u64>,
    transfers: Transfers,
    /// Until when each tagged nullifier waits before another `newRoot` spend of its note
    /// (`ROOT_COOLDOWN_SECONDS`).
    root_cooldowns: BTreeMap<String, u64>,
}
impl Engine {
    fn outstanding_wei(&self, exclude: Option<&str>) -> Result<primitives::U256> {
        self.journal
            .data
            .records
            .iter()
            .filter(|(id, _)| exclude != Some(id.as_str()))
            .filter_map(|(_, record)| record.signed.as_ref())
            .filter(|signed| signed["nonceConsumed"] != true)
            .try_fold(gap::reserved(&self.journal.data)?, |sum, signed| {
                quote::add(sum, uint(signed["cost"].as_str().unwrap_or(""))?)
            })
    }

    /// One treasury operation: a call to send, or a change to the earned tokens in the journal.
    async fn execute(&mut self, call: ExecutorCall) -> Result<primitives::B256> {
        let (hash, next) = match call {
            ExecutorCall::Send(call, amounts) => return self.send_call(call, None, amounts).await,
            ExecutorCall::Credit(hash, credit) => {
                let mut next = self.journal.data.clone();
                next.credit(Some(hash), credit);
                (hash, next)
            }
            ExecutorCall::Resolve(hash, reverted) => {
                let mut next = self.journal.data.clone();
                next.resolve_swap(hash, reverted)?;
                (hash, next)
            }
        };
        self.journal
            .commit(next)
            .context(AdmissionError::StorageUnavailable)?;
        Ok(hash)
    }

    async fn sponsor(&mut self, call: Sponsored) -> Result<primitives::B256> {
        self.send_call(call, None, None).await
    }

    /// One sponsored call, under the same rules as a signed intent: only at the next executable
    /// nonce, within the transaction and daily budgets, and committed to the journal before it is
    /// broadcast. A call that never reaches the chain leaves a gap the nonce repair fills.
    ///
    /// `intent` is the intent record it is sent for, when there is one, and `amounts` the earned
    /// tokens a fee swap sells. Its reservation is charged to the day's budget until its receipt
    /// replaces it (`reconcile_charges`). A `commitRoot` is also held to `rootCommitBudgetWei`
    /// until a fee pays for it.
    async fn send_call(
        &mut self,
        call: Sponsored,
        intent: Option<&str>,
        amounts: Option<Amounts>,
    ) -> Result<primitives::B256> {
        use alloy::{
            consensus::{SignableTransaction, TxEip1559},
            eips::Encodable2718,
            primitives::TxKind,
            signers::SignerSync,
        };
        // A transaction mined since gives its unused reservation back before this one is judged.
        self.reconcile_charges().await;
        let worker = &self.worker;
        let config = &worker.config;
        let rpc = &worker.rpc;
        let target = call.to;
        let root_commit = call.to == config.pool
            && call
                .input
                .starts_with(&<crate::domain::abi::SealPool::commitRootCall as alloy::sol_types::SolCall>::SELECTOR);
        ensure!(!priority::waiting(), nonce::Delay("executor_busy"));
        ensure!(
            !config.pause_signing && config.mode != "simulate",
            nonce::Delay("signing_paused")
        );
        // An intent is cancelled by its owner spending a note: the executor never calls the
        // intent adapter.
        ensure!(
            Some(call.to) != config.intent_adapter,
            nonce::Delay("intent_adapter")
        );
        let signer = worker
            .signer
            .as_ref()
            .filter(|signer| signer.address() == config.executor)
            .ok_or(nonce::Delay("signing_paused"))?;
        let head = rpc.head(config).await?;
        let cap = uint(&config.max_fee_per_gas_wei)?;
        ensure!(head.max_fee <= cap, nonce::Delay("gas_price_limit"));
        let count = |tag: Value| async move {
            rpc::number(
                &rpc.request("eth_getTransactionCount", json!([config.executor, tag]))
                    .await?,
            )
        };
        let latest = count(head.at()).await?;
        let pending = count(json!("pending")).await?;
        ensure!(
            self.journal.data.next_nonce <= latest
                && pending == latest
                && self.journal.data.nonce_repair.is_none(),
            nonce::Delay("executor_busy")
        );
        let request = json!({"from":config.executor,"to":call.to,"data":call.input,"value":format!("{:#x}", call.value)});
        // A revert surfaces as `SimulationRevert`, naming the contract error.
        rpc.request("eth_call", json!([request, head.at()])).await?;
        let estimate = rpc::number(
            &rpc.request("eth_estimateGas", json!([request, head.tag()]))
                .await?,
        )?;
        let gas = (estimate.saturating_mul(config.gas_headroom_bps) / 10_000)
            .clamp(21_000, worker::MAX_TRANSACTION_GAS);
        ensure!(
            estimate <= gas,
            "Sponsored call exceeds the transaction gas cap"
        );
        let max_fee = sponsored_fee_cap(&head, cap);
        let priced = rpc::Head { max_fee, ..head };
        // Empty access list. 256 bytes covers all other EIP-1559 fields including the signature.
        let unsigned_bytes = (call.input.len() as u64).saturating_add(256);
        let (execution, l1, operator) = rpc.costs(config, &priced, gas, unsigned_bytes).await?;
        let cost = quote::add(quote::add(execution, l1)?, operator)?;
        ensure!(
            cost <= uint(&config.max_transaction_wei)?,
            nonce::Delay("transaction_budget")
        );
        let day = now() / 86400;
        let daily = uint(
            self.journal
                .data
                .budgets
                .get(&day.to_string())
                .map(String::as_str)
                .unwrap_or("0"),
        )?;
        ensure!(
            quote::add(daily, cost)? <= uint(&config.daily_budget_wei)?,
            nonce::Delay("daily_budget")
        );
        // Reserve the signing cap in both budgets. The next block's expected price cannot
        // bound the cost of a transaction mined later.
        if root_commit {
            ensure!(
                quote::add(root_commit_spend(&self.journal.data, day), cost)?
                    <= uint(&config.root_commit_budget_wei)?,
                nonce::Delay("root_commit_budget")
            );
        }
        let balance = rpc::quantity(
            &rpc.request("eth_getBalance", json!([config.executor, "pending"]))
                .await?,
        )?;
        ensure!(
            balance >= quote::add(quote::add(self.outstanding_wei(None)?, cost)?, call.value)?,
            nonce::Delay("insufficient_balance")
        );
        let tx = TxEip1559 {
            chain_id: config.chain_id,
            nonce: latest,
            gas_limit: gas,
            max_fee_per_gas: priced.max_fee.try_into()?,
            max_priority_fee_per_gas: priced.priority.try_into()?,
            to: TxKind::Call(call.to),
            value: call.value,
            input: call.input,
            ..Default::default()
        };
        ensure!(!priority::waiting(), nonce::Delay("executor_busy"));
        let signature = signer.sign_hash_sync(&tx.signature_hash())?;
        let signed = tx.into_signed(signature);
        let bytes = signed.encoded_2718();
        let deadline = rfq::bundle_deadline(config, target, &signed.tx().input, bytes.len())?;
        if let Some(end) = deadline {
            ensure!(
                quote::has_inclusion_window(end, priced.timestamp.max(now())),
                nonce::Delay("inclusion_window")
            );
        }
        let hash = primitives::keccak256(&bytes);
        let raw = format!("0x{}", hex::encode(bytes));
        rpc.canonical(&priced).await?;
        let mut next = self.journal.data.clone();
        next.next_nonce = latest + 1;
        if let Some(amounts) = amounts {
            ensure!(
                config
                    .treasury
                    .as_ref()
                    .is_some_and(|policy| policy.gas_wallet.is_some()
                        && target == policy.router
                        && call.value.is_zero()),
                "Invalid fee swap"
            );
            next.reserve_swap(Swap {
                hash,
                nonce: latest,
                amounts,
            })?;
        }
        next.rfq_bundle = deadline.map(|_| journal::RfqBundle {
            raw: raw.clone(),
            attempted_block: Some(priced.number),
        });
        next.budgets
            .insert(day.to_string(), quote::add(daily, cost)?.to_string());
        next.charges.insert(
            format!("{hash:#x}"),
            journal::Charge {
                day,
                wei: cost.to_string(),
                sent_at: now(),
                root_commit,
                mined: false,
                intent: intent.map(str::to_owned),
            },
        );
        self.journal
            .commit(next)
            .context(AdmissionError::StorageUnavailable)?;
        let accepted = super::submitter::send_until(config, rpc, &raw, deadline)
            .await
            .is_ok();
        self.sponsored = deadline.is_none().then(|| (latest, now()));
        log(
            if accepted {
                "sponsored transaction sent"
            } else {
                "sponsored submission unavailable"
            },
            json!({"target":target,"valueWei":call.value.to_string(),"transactionHash":hash,"nonce":latest,"gas":gas}),
        );
        Ok(hash)
    }

    /// Replaces each mined sponsored transaction's reservation in its day's budget with what its
    /// receipt says it cost (`rpc::receipt_fee`), and forgets the charges no budget needs any more:
    /// a mined transaction's, unless it is a root commit no fee has paid for yet, which counts until
    /// its day ends, and an unmined one's a day after it was sent: its nonce went to another
    /// transaction (`gap`), and its reservation stays. A receipt the RPC cannot serve yet is read
    /// again at the next tick.
    async fn reconcile_charges(&mut self) {
        if self.journal.data.charges.is_empty() {
            return;
        }
        let today = now() / 86400;
        let mut next = self.journal.data.clone();
        for (hash, charge) in next.charges.iter_mut().filter(|(_, charge)| !charge.mined) {
            let Ok(receipt) = self
                .worker
                .rpc
                .request("eth_getTransactionReceipt", json!([hash]))
                .await
            else {
                continue;
            };
            if !receipt["transactionHash"]
                .as_str()
                .is_some_and(|id| id.eq_ignore_ascii_case(hash))
            {
                continue;
            }
            charge.mined = true;
            if let Some(fee) = rpc::receipt_fee(self.worker.config.chain_id, &receipt)
                && let Ok(reserved) = uint(&charge.wei)
            {
                release(&mut next.budgets, charge.day, reserved, fee);
                charge.wei = fee.to_string();
            }
        }
        next.charges.retain(|_, charge| {
            if charge.mined {
                charge.root_commit && charge.day >= today
            } else {
                now() < charge.sent_at.saturating_add(86400)
            }
        });
        if next != self.journal.data && self.journal.commit(next).is_err() {
            log("recovery storage unavailable", json!({}));
        }
    }

    /// The executor's mined nonce, read only while a signed transaction awaits it.
    async fn latest_nonce(&self, view: &std::sync::Mutex<View>) -> Option<u64> {
        if !self
            .journal
            .data
            .records
            .values()
            .any(|r| r.signed.is_some())
        {
            return None;
        }
        let latest = self
            .worker
            .rpc
            .request(
                "eth_getTransactionCount",
                json!([self.worker.config.executor, "latest"]),
            )
            .await
            .and_then(|value| rpc::number(&value))
            .ok()?;
        let block = *self.worker.rpc.blocks().borrow();
        view.lock().unwrap().observe_nonce(latest, block);
        Some(latest)
    }

    /// A new block: settles the transaction holding the next nonce, retires expired deferred
    /// intents, and returns the deferred intents to evaluate again, soonest deadline first. With
    /// nothing signed or deferred it makes no RPC call.
    async fn on_block(&mut self, view: &std::sync::Mutex<View>) -> VecDeque<String> {
        if let Err(error) = self.recover_rfq().await {
            log("RFQ bundle delayed", json!({"reason":gap_delay(&error).0}));
        }
        let expired: Vec<_> = self
            .journal
            .data
            .records
            .iter()
            .filter(|(_, r)| r.state == "deferred" && r.completed_at.is_none())
            .filter(|(_, r)| r.signed.is_none() && r.deadline <= now())
            .map(|(id, _)| id.clone())
            .collect();
        for id in expired {
            // Expiry needs no chain read: the record is only finished.
            self.advance_saved(&id, false).await;
        }
        if let Some(latest) = self.latest_nonce(view).await {
            let (ids, _) = recovery_order(&self.journal.data.records, "", Some(latest));
            if let Some(blocking) = ids.first()
                && check_on_block(
                    self.worker.config.chain_id,
                    &self.journal.data.records[blocking],
                    latest,
                )
            {
                self.advance_saved(blocking, false).await;
            }
        }
        recheck_order(&self.journal.data)
    }

    async fn recover_gap(&mut self) -> Result<()> {
        if self.recover_rfq().await? {
            return Ok(());
        }
        // A sponsored call that holds the last nonce is in the mempool, not missing. One that is
        // dropped is repaired once this window passes.
        if self.sponsored.is_some_and(|(nonce, at)| {
            nonce + 1 == self.journal.data.next_nonce
                && self.journal.data.nonce_repair.is_none()
                && now().saturating_sub(at) < 2 * nonce::RETRY_SECONDS
        }) {
            return Ok(());
        }
        let day = now() / 86400;
        let Some(plan) = gap::plan(&self.worker, &self.journal.data).await? else {
            return Ok(());
        };
        let mut next = self.journal.data.clone();
        let (event, nonce, hash) = match plan {
            nonce::Plan::Save {
                signed,
                reserve,
                event,
            } => {
                ensure!(now() / 86400 == day, "Budget day changed");
                let daily = uint(
                    next.budgets
                        .get(&day.to_string())
                        .map(String::as_str)
                        .unwrap_or("0"),
                )?;
                next.budgets
                    .insert(day.to_string(), quote::add(daily, reserve)?.to_string());
                let nonce = signed["nonce"].clone();
                let hash = signed["hash"].clone();
                next.nonce_repair = Some(signed);
                (event, nonce, hash)
            }
            nonce::Plan::Status(status) => {
                let saved = next
                    .nonce_repair
                    .as_mut()
                    .ok_or_else(|| anyhow::anyhow!("Missing nonce repair"))?;
                let nonce = saved["nonce"].clone();
                let hash = status["hash"].clone();
                let event = match status["state"].as_str() {
                    Some("confirmed" | "nonce_consumed") => {
                        reconcile_signed(&mut next.budgets, saved, &status);
                        next.nonce_repair = None;
                        "nonce gap repair confirmed"
                    }
                    Some("broadcast") if saved["state"] != "broadcast" => {
                        saved["state"] = json!("broadcast");
                        "nonce gap repair broadcast"
                    }
                    _ => return Ok(()),
                };
                (event, nonce, hash)
            }
        };
        self.journal
            .commit(next)
            .context(AdmissionError::StorageUnavailable)?;
        log(event, json!({"nonce":nonce,"transactionHash":hash}));
        Ok(())
    }

    async fn publish(&self) {
        let mut statuses = self.statuses.write().await;
        // Received requests may still be waiting in the channel.
        statuses.retain(|id, value| {
            self.journal.data.records.contains_key(id) || value["progress"]["stage"] == "received"
        });
        for (id, record) in self.journal.data.records.iter() {
            statuses.insert(id.clone(), journal::status(Some(record)));
        }
    }
    fn reporter(&self, id: &str) -> Reporter {
        Reporter {
            statuses: self.statuses.clone(),
            id: id.into(),
        }
    }
    async fn capture_progress(&self, id: &str, record: &mut Record) {
        if let Some(value) = self.statuses.read().await.get(id) {
            record.progress = serde_json::from_value(value["progress"].clone())
                .ok()
                .or(record.progress.take());
        }
    }

    async fn submit(&mut self, request: Value) -> Result<Value> {
        let capability = request["quote"]["id"]
            .as_str()
            .ok_or(AdmissionError::Invalid)?;
        let id = journal::id(capability).map_err(|_| AdmissionError::Invalid)?;
        let digest = request_digest(&request)?;
        if let Some(old) = self.journal.data.records.get(&id) {
            ensure!(
                old.digest == digest || old.request.as_ref() == Some(&request),
                AdmissionError::Conflict
            );
            log("intent retry received", json!({"intent":id}));
            self.advance_saved(&id, true).await;
        } else {
            ensure!(
                self.journal.data.has_admission_capacity(),
                AdmissionError::Capacity
            );
            let deadline: u64 = request["quote"]["deadline"]
                .as_str()
                .ok_or(AdmissionError::Invalid)?
                .parse()
                .map_err(|_| AdmissionError::Invalid)?;
            ensure!(
                quote::has_inclusion_window(deadline, now()),
                AdmissionError::Invalid
            );
            let operation = Record::operation_of(&request);
            log(
                "intent received",
                json!({"intent":id,"operation":operation}),
            );
            // Reconcile the executor before evaluating another intent. Otherwise
            // a receipt or consumed nonce waits for the periodic tick while a
            // fresh request is rejected against stale reservations.
            if self
                .journal
                .data
                .records
                .values()
                .any(|r| r.signed.is_some())
            {
                let latest = self
                    .worker
                    .rpc
                    .request(
                        "eth_getTransactionCount",
                        json!([self.worker.config.executor, "latest"]),
                    )
                    .await
                    .and_then(|value| rpc::number(&value))
                    .ok();
                let (ids, _) = recovery_order(&self.journal.data.records, "", latest);
                if let Some(blocking) = ids.first() {
                    // Only recover signed work here; unsigned requests may be
                    // superseded by this submission after successful validation.
                    if self.journal.data.records[blocking].signed.is_some() {
                        self.advance_saved(blocking, false).await;
                    }
                }
            }
            self.evaluate(
                &id,
                Record {
                    progress: None,
                    digest,
                    state: "deferred".into(),
                    deadline,
                    nullifiers: vec![],
                    request: Some(request),
                    signed: None,
                    hash: None,
                    reason: None,
                    remote: false,
                    completed_at: None,
                    operation,
                    follow_up: None,
                },
            )
            .await?;
            self.advance_saved(&id, false).await;
        }
        Ok(journal::status(self.journal.data.records.get(&id)))
    }
    async fn advance_saved(&mut self, id: &str, evaluate: bool) {
        if let Err(error) = self.advance(id, evaluate).await {
            // Only publish static error codes; provider text may contain credentials.
            let reason = error
                .downcast_ref::<nonce::Delay>()
                .map(ToString::to_string)
                .unwrap_or_else(|| {
                    error
                        .downcast_ref::<AdmissionError>()
                        .unwrap_or(&AdmissionError::Unavailable)
                        .to_string()
                });
            let observed: Option<progress::Progress> = self
                .statuses
                .read()
                .await
                .get(id)
                .and_then(|v| serde_json::from_value(v["progress"].clone()).ok());
            let mut next = self.journal.data.clone();
            let mut changed = false;
            if let Some(record) = next.records.get_mut(id)
                && (observed.as_ref().is_some_and(|p| {
                    record
                        .progress
                        .as_ref()
                        .is_none_or(|old| p.revision > old.revision)
                }) || if record.completed_at.is_some() {
                    record
                        .signed
                        .as_ref()
                        .is_some_and(|s| s["recoveryReason"].as_str() != Some(&reason))
                } else {
                    record.reason.as_deref() != Some(&reason)
                })
            {
                record.progress = observed.or(record.progress.take());
                if record.completed_at.is_some() {
                    record.signed.as_mut().unwrap()["recoveryReason"] = json!(reason);
                } else {
                    record.reason = Some(reason.clone());
                }
                if self.journal.commit(next).is_err() {
                    log("recovery storage unavailable", json!({"intent":id}));
                } else {
                    changed = true;
                }
            }
            if changed {
                log(
                    "transaction retry delayed",
                    json!({"intent":id,"reason":reason,"nonce":self.journal.data.records.get(id).and_then(|r| r.signed.as_ref()).map(|s| &s["nonce"])}),
                );
            }
        }
        self.publish().await;
    }
    async fn evaluate(&mut self, id: &str, mut entry: Record) -> Result<()> {
        let day = now() / 86400;
        let input = worker::DirectInput {
            enqueue: serde_json::from_value(
                entry
                    .request
                    .clone()
                    .ok_or_else(|| anyhow::anyhow!("Missing request"))?,
            )?,
            next_nonce: self.journal.data.next_nonce,
            outstanding_wei: self.outstanding_wei(None)?.to_string(),
            daily_spent_wei: self
                .journal
                .data
                .budgets
                .get(&day.to_string())
                .cloned()
                .unwrap_or("0".into()),
        };
        let evaluation = REPORTER
            .scope(
                self.reporter(id),
                Box::pin(worker::evaluate_direct(
                    &self.worker.config,
                    &self.worker.rpc,
                    input,
                    &self.worker.quote_key,
                    &self.worker.submission_key,
                    &self.worker.fee_key,
                    self.worker.signer.as_ref(),
                )),
            )
            .await;
        self.capture_progress(id, &mut entry).await;
        let mut decision = match evaluation {
            Ok(decision) => decision,
            Err(error)
                if matches!(
                    error.downcast_ref::<AdmissionError>(),
                    Some(AdmissionError::SimulationFailed(_))
                ) && self.journal.data.records.contains_key(id) =>
            {
                // A `newRoot` intent whose root a note overtook: its notes wait before another
                // `newRoot` spend of them (`ROOT_COOLDOWN_SECONDS`).
                if error.downcast_ref::<AdmissionError>()
                    == Some(&AdmissionError::SimulationFailed("UnknownRoot"))
                    && entry
                        .request
                        .as_ref()
                        .is_some_and(|request| request["quote"]["newRoot"] == true)
                {
                    let time = now();
                    self.root_cooldowns.retain(|_, until| *until > time);
                    for nullifier in &entry.nullifiers {
                        self.root_cooldowns
                            .insert(nullifier.clone(), time + ROOT_COOLDOWN_SECONDS);
                    }
                }
                return self.finish(id, entry, "simulation_failed").await;
            }
            Err(error)
                if error.downcast_ref() == Some(&AdmissionError::DepositListed)
                    && self.journal.data.records.contains_key(id) =>
            {
                return self.finish(id, entry, "deposit_address_listed").await;
            }
            Err(error) => return Err(error),
        };
        ensure!(now() / 86400 == day, "Budget day changed; retry required");
        let mut state = decision["state"].as_str().unwrap_or("invalid").to_owned();
        if state == "rejected" {
            return match decision["reason"].as_str() {
                // Match the wall-clock cutoff in submit. A new request that
                // already misses the chain cutoff cannot earn a signed receipt.
                Some("expired") if !self.journal.data.records.contains_key(id) => {
                    Err(AdmissionError::Invalid.into())
                }
                Some("expired") => self.finish(id, entry, "expired").await,
                Some("simulation_complete") => self.finish(id, entry, "simulation_complete").await,
                _ => anyhow::bail!("Invalid direct rejection"),
            };
        }
        if state == "invalid" {
            log(
                "intent rejected",
                json!({"intent":id,"reason":"invalid_intent"}),
            );
            if self.journal.data.records.contains_key(id) {
                self.finish(id, entry, "invalid_intent").await?;
            } else {
                anyhow::bail!(AdmissionError::Invalid);
            }
            return Ok(());
        }
        let nullifiers: Vec<String> = serde_json::from_value(decision["nullifiers"].clone())?;
        ensure!(!nullifiers.is_empty(), "Missing nullifiers");
        if state == "commit_root"
            && nullifiers.iter().any(|nullifier| {
                self.root_cooldowns
                    .get(nullifier)
                    .is_some_and(|until| *until > now())
            })
        {
            if self.journal.data.records.contains_key(id) {
                return self.finish(id, entry, "simulation_failed").await;
            }
            anyhow::bail!(AdmissionError::SimulationFailed("UnknownRoot"));
        }
        let conflicts: Vec<_> = self
            .journal
            .data
            .records
            .iter()
            .filter(|(other_id, other)| {
                *other_id != id
                    && other.completed_at.is_none()
                    && other.nullifiers.iter().any(|n| nullifiers.contains(n))
            })
            .map(|(id, record)| (id.clone(), record.clone()))
            .collect();
        // Keep validated replacements for the lifespan of the quote. Count only
        // supersessions of the same input; unrelated spends remain independent.
        if !conflicts.is_empty() {
            let recent = now().saturating_sub(300);
            let repeated = self
                .journal
                .data
                .records
                .values()
                .filter(|r| {
                    r.reason.as_deref() == Some("superseded")
                        && r.completed_at.is_some_and(|at| at >= recent)
                        && r.nullifiers.iter().any(|n| nullifiers.contains(n))
                })
                .take(4)
                .count();
            ensure!(repeated < 4, AdmissionError::Conflict);
        }
        // This request has passed authorization and on-chain simulation. It can
        // replace unsigned work, but cannot revoke bytes already signed for the
        // network. Keep quote-ID/ciphertext conflicts separate from this case.
        let mut reconciled = false;
        for (blocking_id, _) in conflicts.iter().filter(|(_, r)| r.signed.is_some()) {
            // The conflicting intent need not be the executor's oldest nonce.
            // Reconcile its receipt before declaring these inputs unavailable.
            Box::pin(self.advance_saved(blocking_id, false)).await;
            let blocking = &self.journal.data.records[blocking_id];
            if blocking.completed_at.is_none() {
                log(
                    "intent inputs reserved",
                    json!({
                        "intent":id,"blockingIntent":blocking_id,"state":blocking.state,
                        "reason":blocking.reason,"deadline":blocking.deadline,
                        "nonce":blocking.signed.as_ref().map(|s| &s["nonce"])
                    }),
                );
                anyhow::bail!(AdmissionError::InputsReserved);
            }
            reconciled = true;
        }
        if reconciled {
            // Chain state, nonce and gas reservations may have changed. Discard
            // this decision and simulate again; cleared records cannot recur.
            return Box::pin(self.evaluate(id, entry)).await;
        }
        // Delete remote copies before retiring their local owners. If deletion
        // fails, the original remains recoverable and the new request can retry.
        for (old_id, old) in &conflicts {
            if old.remote {
                self.remove_deferred(old_id)
                    .await
                    .context(AdmissionError::StorageUnavailable)?;
            }
        }
        // A spend proved against the pool's current root waits for that root's own commit.
        if state == "commit_root" {
            let reason = self
                .commit_root_first(id, &decision, entry.deadline)
                .await?;
            decision =
                json!({"state":"deferred","reason":reason,"operation":decision["operation"]});
            state = "deferred".into();
        }
        let mut next = self.journal.data.clone();
        for (old_id, _) in &conflicts {
            let old = next.records.get_mut(old_id).unwrap();
            old.state = "rejected".into();
            old.reason = Some(
                if old.deadline <= now() {
                    "expired"
                } else {
                    "superseded"
                }
                .into(),
            );
            old.completed_at = Some(now());
            old.request = None;
            old.remote = false;
        }
        let mut record = entry;
        record.nullifiers = nullifiers;
        if state == "deferred" {
            record.state = "deferred".into();
            record.reason = decision["reason"].as_str().map(str::to_owned);
            record.remote = true; // A timed out INSERT may have committed.
            let changed = self
                .journal
                .data
                .records
                .get(id)
                .is_none_or(|old| old.reason != record.reason);
            next.records.insert(id.into(), record.clone());
            self.journal
                .commit(next)
                .context(AdmissionError::StorageUnavailable)?;
            self.publish().await;
            if changed {
                crate::transport::metrics::METRICS
                    .deferral(record.reason.as_deref().unwrap_or("pending"));
                log(
                    "intent deferred",
                    json!({"intent":id,"reason":record.reason,"operation":decision["operation"],"gasEstimate":decision["gasEstimate"],"gasBudget":decision["gasBudget"],"blockingNonce":decision["blockingNonce"],"nextNonce":decision["nextNonce"]}),
                );
            }
            // The encrypted local journal already owns this intent. A database outage
            // must not hide its acceptance or cancel execution/recovery.
            if self.store_deferred(id, &record).await.is_err() {
                log(
                    "deferred storage retry pending",
                    json!({"intent":id,"reason":"deferred_storage_unavailable"}),
                );
            }
        } else {
            ensure!(state == "signed", "Invalid decision");
            ensure!(now() / 86400 == day, "Budget day changed; retry required");
            let nonce = decision["nonce"]
                .as_u64()
                .ok_or_else(|| anyhow::anyhow!("Invalid nonce"))?;
            ensure!(
                nonce >= next.next_nonce && nonce < u64::MAX,
                "Invalid nonce"
            );
            next.next_nonce = nonce + 1;
            next.budgets.insert(
                day.to_string(),
                quote::add(
                    uint(
                        next.budgets
                            .get(&day.to_string())
                            .map(String::as_str)
                            .unwrap_or("0"),
                    )?,
                    uint(decision["cost"].as_str().unwrap_or(""))?,
                )?
                .to_string(),
            );
            // Another lane may hold these notes: no bytes are saved, so none are broadcast,
            // until this lane holds every one of them.
            if self.worker.config.lane_reservations {
                let keys: Vec<String> = serde_json::from_value(decision["laneKeys"].clone())
                    .context(AdmissionError::Invalid)?;
                let expires = decision["quote"]["deadline"]
                    .as_str()
                    .and_then(|deadline| deadline.parse::<u64>().ok())
                    .unwrap_or(record.deadline);
                self.reserve_lanes(id, &keys, expires).await?;
            }
            record.state = "signed".into();
            record.reason = None;
            record.request = None;
            record.hash = decision["hash"].as_str().map(str::to_owned);
            decision["budgetDay"] = json!(day);
            record.signed = Some(decision);
            next.records.insert(id.into(), record.clone());
            self.journal
                .commit(next)
                .context(AdmissionError::StorageUnavailable)?;
            crate::transport::metrics::METRICS.batch(
                "relayed",
                1,
                record
                    .signed
                    .as_ref()
                    .and_then(|s| s["gas"].as_u64())
                    .unwrap_or_default(),
            );
            log(
                "transaction signed",
                json!({"intent":id,"operation":record.operation,"transactionHash":record.hash,"nonce":nonce,"subsidizeTestnetGas":self.worker.config.subsidize_testnet_gas}),
            );
        }
        for (old_id, _) in conflicts {
            log(
                "unsigned intent replaced",
                json!({"intent":old_id,"replacementIntent":id}),
            );
        }
        self.publish().await;
        Ok(())
    }
    /// Sends `commitRoot` ahead of intent `id`'s spend, which proves against the pool's current,
    /// uncommitted root, and returns why the intent waits. Its spend is signed only once the pool
    /// knows that root (`worker::Prepared::commits_root`): a note landing first then costs the
    /// relayer this commit, within `rootCommitBudgetWei`, never a reverted spend or a stalled
    /// nonce, and no spend that commits a root inline is ever signed or broadcast. A commit of this
    /// intent's still unmined is waited for; one dropped is sent again.
    async fn commit_root_first(
        &mut self,
        id: &str,
        decision: &Value,
        deadline: u64,
    ) -> Result<String> {
        use alloy::sol_types::SolCall;
        self.reconcile_charges().await;
        let time = now();
        if self.journal.data.charges.values().any(|charge| {
            charge.intent.as_deref() == Some(id)
                && !charge.mined
                && time < charge.sent_at + ROOT_COMMIT_RESEND_SECONDS
        }) {
            return Ok("root_commit_pending".into());
        }
        // Another lane may hold these notes: it would commit the same root.
        if self.worker.config.lane_reservations {
            let keys: Vec<String> = serde_json::from_value(decision["laneKeys"].clone())
                .context(AdmissionError::Invalid)?;
            self.reserve_lanes(id, &keys, deadline).await?;
        }
        let commit = Sponsored {
            to: self.worker.config.pool,
            value: primitives::U256::ZERO,
            input: crate::domain::abi::SealPool::commitRootCall {}
                .abi_encode()
                .into(),
        };
        Ok(match self.send_call(commit, Some(id), None).await {
            Ok(hash) => {
                log(
                    "root commit sent",
                    json!({"intent":id,"transactionHash":hash}),
                );
                "root_commit_pending"
            }
            Err(error) => error
                .downcast_ref::<nonce::Delay>()
                .map_or("root_commit_unavailable", |delay| delay.0),
        }
        .into())
    }
    async fn finish(&mut self, id: &str, mut record: Record, reason: &str) -> Result<()> {
        let operation = record.operation.clone();
        if record.remote {
            self.remove_deferred(id).await?;
        }
        record.state = "rejected".into();
        record.request = None;
        record.remote = false;
        record.reason = Some(reason.into());
        record.completed_at = Some(now());
        record.nullifiers.clear();
        let mut next = self.journal.data.clone();
        next.records.insert(id.into(), record);
        self.journal
            .commit(next)
            .context(AdmissionError::StorageUnavailable)?;
        self.release_lanes(id).await;
        log(
            "intent rejected",
            json!({"intent":id,"operation":operation,"reason":reason}),
        );
        Ok(())
    }
    async fn advance(&mut self, id: &str, evaluate: bool) -> Result<()> {
        let Some(mut entry) = self.journal.data.records.get(id).cloned() else {
            return Ok(());
        };
        if !entry.needs_recovery() {
            return Ok(());
        }
        if entry.state == "deferred" {
            if entry.deadline <= now() {
                return self.finish(id, entry, "expired").await;
            }
            if evaluate {
                if priority::waiting() {
                    return Ok(());
                }
                let _lease = priority::enter();
                self.evaluate(id, entry).await?;
            }
            entry = self.journal.data.records[id].clone();
            if entry.completed_at.is_some() || entry.signed.is_none() {
                return Ok(());
            }
        }
        if entry.remote {
            self.remove_deferred(id).await?;
            let mut next = self.journal.data.clone();
            next.records.get_mut(id).unwrap().remote = false;
            self.journal
                .commit(next)
                .context(AdmissionError::StorageUnavailable)?;
            entry.remote = false;
        }
        let signed = entry
            .signed
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("Missing signed transaction"))?;
        let day = now() / 86400;
        let daily = uint(
            self.journal
                .data
                .budgets
                .get(&day.to_string())
                .map(String::as_str)
                .unwrap_or("0"),
        )?;
        let outstanding = self.outstanding_wei(Some(id))?;
        let result = match REPORTER
            .scope(
                self.reporter(id),
                Box::pin(nonce::plan(
                    &self.worker,
                    signed,
                    entry.completed_at.is_some(),
                    daily,
                    outstanding,
                )),
            )
            .await?
        {
            nonce::Plan::Status(result) => result,
            nonce::Plan::Save {
                signed,
                reserve,
                event,
            } => {
                ensure!(now() / 86400 == day, "Budget day changed");
                let mut next = self.journal.data.clone();
                next.budgets
                    .insert(day.to_string(), quote::add(daily, reserve)?.to_string());
                let record = next.records.get_mut(id).unwrap();
                record.hash = signed["hash"].as_str().map(str::to_owned);
                let hash = record.hash.clone();
                let nonce = signed["nonce"].clone();
                record.signed = Some(signed);
                self.journal
                    .commit(next)
                    .context(AdmissionError::StorageUnavailable)?;
                log(
                    event,
                    json!({"intent":id,"transactionHash":hash,"nonce":nonce}),
                );
                return Ok(());
            }
        };
        // Receipt reconciliation can select any exact candidate stored before
        // broadcast. A fee replacement must never invalidate the original hash.
        let result_hash = result["hash"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("Missing transaction hash"))?;
        let candidates = iter::once(signed["raw"].as_str().unwrap_or("")).chain(
            signed["previousRaw"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str),
        );
        ensure!(
            candidates
                .map(|raw| crypto::decode(raw)
                    .map(|bytes| format!("{:#x}", primitives::keccak256(bytes))))
                .collect::<Result<Vec<_>>>()?
                .iter()
                .any(|h| h.eq_ignore_ascii_case(result_hash)),
            "Unexpected transaction hash"
        );
        let state = result["state"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("Missing state"))?;
        // Once execution is rejected, only reconcile a possible existing receipt.
        // A pending receipt never reopens the intent or triggers another broadcast.
        if state == "receipt_pending" || (entry.completed_at.is_some() && state == "broadcast") {
            return Ok(());
        }
        let observed = self
            .statuses
            .read()
            .await
            .get(id)
            .and_then(|v| serde_json::from_value(v["progress"].clone()).ok());
        let mut next = self.journal.data.clone();
        let record = next.records.get_mut(id).unwrap();
        record.progress = observed.or(entry.progress.clone());
        if state == "broadcast" {
            let progress = record.progress.get_or_insert_with(Default::default);
            // Mined: a transfer's envelopes go to the archive now, as an upload would be accepted
            // then, rather than once the confirmations its status waits for have passed.
            if result["included"] == true
                && result["success"] == true
                && progress.stage != "confirming"
                && let Some(payloads) = signed["transferPayloads"].as_array()
            {
                self.keep_transfer(id, payloads);
            }
            progress.advance(
                if result["included"] == true {
                    "confirming"
                } else {
                    "broadcast"
                },
                None,
                None,
            );
            // Included and succeeded: the consolidation this payment paid for goes now
            // (`Engine::follow_ups`). It spends other notes, so it waits for no finality, which on
            // Ethereum comes after the deadline it shares with the quote. A reorg can only cost
            // the relayer its gas.
            if result["included"] == true
                && result["success"] == true
                && record.follow_up.is_none()
                && let Some(follow) = signed.get("followUp").filter(|f| f.is_object())
            {
                let mut follow = follow.clone();
                follow["state"] = json!("waiting");
                record.follow_up = Some(follow);
            }
        }
        record.hash = Some(result_hash.into());
        // An RPC losing mempool visibility does not undo a prior broadcast.
        record.state = if state == "signed" && entry.state == "broadcast" {
            "broadcast"
        } else {
            state
        }
        .into();
        record.reason = (state == "signed").then(|| "broadcast_pending".into());
        if state == "nonce_consumed" {
            record.state = "rejected".into();
            record.reason = entry
                .reason
                .clone()
                .filter(|_| entry.completed_at.is_some())
                .or_else(|| Some("executor_nonce_consumed".into()));
            record.request = None;
            record.nullifiers.clear();
            record.completed_at = Some(now());
            // Keep all candidate bytes for late receipt reconciliation, without
            // reserving gas or blocking inputs for an already finalized nonce.
            record.signed.as_mut().unwrap()["nonceConsumed"] = json!(true);
        }
        // The day's budget keeps what the mined transaction, or its cancellation, cost.
        if matches!(state, "confirmed" | "cancelled") {
            reconcile_signed(&mut next.budgets, signed, &result);
        }
        if state == "cancelled" {
            record.state = "rejected".into();
            record.reason = entry.reason.clone().or_else(|| Some("expired".into()));
            record.signed = None;
            record.nullifiers.clear();
            record.completed_at = Some(now());
        }
        if state == "rejected" {
            let reason = result["reason"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("Missing rejection reason"))?;
            ensure!(
                ["expired", "simulation_failed"].contains(&reason),
                "Invalid rejection reason"
            );
            record.reason = Some(reason.into());
            record.request = None;
            record.nullifiers.clear();
            record.completed_at = Some(now());
            // Keep exact signed bytes, nonce and spending reservation until a
            // possible prior broadcast is reconciled; do not retry execution.
        }
        if state == "confirmed" {
            let success = result["success"]
                .as_bool()
                .ok_or_else(|| anyhow::anyhow!("Missing outcome"))?;
            if success
                && let (Some(commitment), Some(payload)) = (
                    signed["feeCommitment"].as_str(),
                    signed["feePayload"].as_str(),
                )
            {
                next.fee_notes.insert(commitment.into(), payload.into());
            }
            if success && let Some(payloads) = signed["transferPayloads"].as_array() {
                self.keep_transfer(id, payloads);
            }
            // The consolidation this payment paid for goes next (`Engine::follow_ups`), unless it
            // went once the payment was included.
            if success
                && record.follow_up.is_none()
                && let Some(follow) = signed.get("followUp").filter(|f| f.is_object())
            {
                let mut follow = follow.clone();
                follow["state"] = json!("waiting");
                record.follow_up = Some(follow);
            }
            // The fee paid for the root committed ahead of this spend: it no longer counts toward
            // `rootCommitBudgetWei`.
            if success {
                for charge in next
                    .charges
                    .values_mut()
                    .filter(|charge| charge.intent.as_deref() == Some(id))
                {
                    charge.root_commit = false;
                }
            }
            record.state = if success { "confirmed" } else { "rejected" }.into();
            record.reason = if success {
                None
            } else {
                Some("transaction_reverted".into())
            };
            record.signed = None;
            record.nullifiers.clear();
            record.completed_at = Some(now());
        }
        let changed = record.state != entry.state
            || record.reason != entry.reason
            || matches!(state, "cancelled" | "nonce_consumed");
        let reason = record.reason.clone();
        let event = record.state.clone();
        let completed = record.completed_at.is_some();
        if state == "confirmed"
            && result["success"] == true
            && let Some(value) = signed.get("tokenFee")
        {
            next.credit(None, serde_json::from_value(value.clone())?);
        }
        self.journal
            .commit(next)
            .context(AdmissionError::StorageUnavailable)?;
        if completed {
            self.release_lanes(id).await;
        }
        if changed {
            let event = match state {
                "rejected" => "intent rejected",
                "nonce_consumed" => "executor nonce reconciled",
                "cancelled" => "nonce cancellation confirmed",
                "signed" => "transaction broadcast retry pending",
                _ => match event.as_str() {
                    "confirmed" => "transaction confirmed",
                    "broadcast" => "transaction broadcast",
                    "failed" => "transaction failed",
                    "unconfirmed" => "transaction unconfirmed",
                    _ => "transaction updated",
                },
            };
            log(event, json!({"operation":entry.operation,"reason":reason}));
        }
        Ok(())
    }
    /// Stores a mined action's memos in the memo store, off the engine's queue: provisional until
    /// the pool's history indexes the event that binds each, and outside the upload quota, since
    /// this relayer saw the action mined. A failure costs only the automatic delivery: the sender
    /// still holds the payment file, and may upload the memo itself.
    fn keep_transfer(&self, id: &str, memos: &[Value]) {
        let Some(store) = self.transfers.get().cloned() else {
            return;
        };
        let memos: Result<Vec<Vec<u8>>> = memos
            .iter()
            .map(|memo| crypto::decode(memo.as_str().unwrap_or_default()))
            .collect();
        let id = id.to_owned();
        tokio::spawn(async move {
            let stored = async {
                for memo in memos? {
                    store
                        .put(
                            primitives::keccak256(&memo),
                            &memo,
                            crate::storage::delivery::Source::Relayed,
                            now(),
                        )
                        .await?;
                }
                anyhow::Ok(())
            }
            .await;
            match stored {
                Ok(()) => log("memos stored", json!({"intent":id})),
                Err(_) => log(
                    "memo storage failed",
                    json!({"intent":id,"action":"the sender can upload the memo or share the payment file"}),
                ),
            }
        });
    }
    /// Sends the consolidations that confirmed payments paid for, and follows each to its
    /// receipt. One at a time, as sponsored executor transactions: each waits for the executor's
    /// lane like any other. A consolidation whose notes another transaction spent, or whose
    /// deadline passed, fails in simulation and is recorded so.
    async fn follow_ups(&mut self) {
        let waiting: Vec<(String, Value)> = self
            .journal
            .data
            .records
            .iter()
            .filter(|(_, record)| record.pending_follow_up())
            .filter_map(|(id, record)| Some((id.clone(), record.follow_up.clone()?)))
            .collect();
        for (id, mut follow) in waiting {
            let before = follow.clone();
            if follow["state"] == "waiting" {
                let sent = match crypto::decode(follow["data"].as_str().unwrap_or_default()) {
                    Ok(data) => {
                        self.sponsor(Sponsored {
                            to: self.worker.config.pool,
                            value: primitives::U256::ZERO,
                            input: data.into(),
                        })
                        .await
                    }
                    Err(_) => Err(rpc::SimulationRevert("ContractReverted").into()),
                };
                match sent {
                    Ok(hash) => {
                        follow["state"] = json!("broadcast");
                        follow["transactionHash"] = json!(hash);
                        follow["sentAt"] = json!(now());
                    }
                    Err(error) if error.downcast_ref::<nonce::Delay>().is_some() => {}
                    Err(error) if error.downcast_ref::<rpc::SimulationRevert>().is_some() => {
                        follow["state"] = json!("failed");
                        follow["reason"] = json!("simulation_failed");
                    }
                    Err(_) => {}
                }
            } else if let Some(hash) = follow["transactionHash"].as_str() {
                let receipt = self
                    .worker
                    .rpc
                    .request("eth_getTransactionReceipt", json!([hash]))
                    .await;
                match receipt {
                    Ok(receipt) if !receipt.is_null() => {
                        let success = receipt["status"] == "0x1";
                        follow["state"] = json!(if success { "confirmed" } else { "failed" });
                        if success && let Some(memo) = follow.get("memo").cloned() {
                            self.keep_transfer(&id, &[memo]);
                        }
                    }
                    // Unmined after ten minutes: the nonce repair owns its nonce now.
                    Ok(_) if now().saturating_sub(follow["sentAt"].as_u64().unwrap_or(0)) > 600 => {
                        follow["state"] = json!("unconfirmed");
                    }
                    _ => {}
                }
            }
            if follow != before {
                let state = follow["state"].clone();
                let mut next = self.journal.data.clone();
                if let Some(record) = next.records.get_mut(&id) {
                    record.follow_up = Some(follow);
                }
                if self.journal.commit(next).is_err() {
                    log("recovery storage unavailable", json!({"intent":id}));
                    continue;
                }
                log(
                    match state.as_str() {
                        Some("broadcast") => "consolidation broadcast",
                        Some("confirmed") => "consolidation confirmed",
                        Some("failed") => "consolidation failed",
                        Some("unconfirmed") => "consolidation unconfirmed",
                        _ => "consolidation updated",
                    },
                    json!({}),
                );
            }
        }
    }
    async fn ensure_database(&mut self) -> Result<()> {
        if self.database_ready {
            return Ok(());
        }
        self.worker
            .db
            .get()
            .await?
            .batch_execute(include_str!("../../migrations/005_deferred.sql"))
            .await?;
        if self.worker.config.lane_reservations {
            self.worker
                .db
                .get()
                .await?
                .batch_execute(include_str!("../../migrations/013_lane_reservations.sql"))
                .await?;
        }
        self.database_ready = true;
        Ok(())
    }
    async fn store_deferred(&mut self, id: &str, record: &Record) -> Result<()> {
        self.ensure_database().await?;
        let mut client = self.worker.db.get().await?;
        let tx = client.transaction().await?;
        tx.batch_execute("SET LOCAL statement_timeout='5s'; SET LOCAL lock_timeout='3s'")
            .await?;
        tx.query_one(
            "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
            &[&id],
        )
        .await?;
        let config = &self.worker.config;
        let envelope = &record.request.as_ref().unwrap()["envelope"];
        tx.execute("INSERT INTO seal_deferred.intents(id,chain_id,pool,executor,deadline,envelope,reason) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(id) DO UPDATE SET reason=excluded.reason", &[&id,&(config.chain_id as i64),&config.pool.to_string(),&config.executor.to_string(),&(record.deadline as i64),envelope,&record.reason.as_deref().unwrap_or("unavailable")]).await?;
        tx.commit().await?;
        Ok(())
    }
    /// Reserves every note of the signed transaction for record `id` in the database the lanes
    /// share, until `expires_at` at the latest. All or nothing: a note another lane holds, and has
    /// not let expire, refuses the reservation with `InputsReserved`. Reserving the same record
    /// again, as after a restart, succeeds.
    async fn reserve_lanes(&mut self, id: &str, keys: &[String], expires_at: u64) -> Result<()> {
        ensure!(!keys.is_empty(), AdmissionError::Invalid);
        let reserved: Result<usize> = async {
            self.ensure_database().await?;
            let mut client = self.worker.db.get().await?;
            let tx = client.transaction().await?;
            tx.batch_execute("SET LOCAL statement_timeout='5s'; SET LOCAL lock_timeout='3s'")
                .await?;
            let config = &self.worker.config;
            let lane = config.executor.to_string().to_lowercase();
            let mut held = 0;
            for key in keys {
                held += tx
                    .query_opt(
                        "INSERT INTO seal_lanes.reservations(key,chain_id,pool,lane,record,expires_at)
                         VALUES($1,$2,$3,$4,$5,$6)
                         ON CONFLICT(key) DO UPDATE SET lane=excluded.lane,record=excluded.record,
                           expires_at=excluded.expires_at
                         WHERE seal_lanes.reservations.expires_at <= $7
                            OR (seal_lanes.reservations.lane=excluded.lane
                                AND seal_lanes.reservations.record=excluded.record)
                         RETURNING key",
                        &[
                            key,
                            &(config.chain_id as i64),
                            &config.pool.to_string().to_lowercase(),
                            &lane,
                            &id,
                            &i64::try_from(expires_at.min(i64::MAX as u64))?,
                            &(now() as i64),
                        ],
                    )
                    .await?
                    .is_some() as usize;
            }
            if held == keys.len() {
                tx.commit().await?;
            }
            Ok(held)
        }
        .await;
        match reserved {
            Ok(held) if held == keys.len() => Ok(()),
            Ok(_) => {
                log(
                    "intent inputs reserved",
                    json!({"intent":id,"reason":"another executor lane holds these notes"}),
                );
                Err(AdmissionError::InputsReserved.into())
            }
            Err(_) => Err(AdmissionError::StorageUnavailable.into()),
        }
    }
    /// Lets other lanes spend the notes record `id` reserved, once it no longer needs them. A
    /// failure leaves the reservation to its expiry.
    async fn release_lanes(&mut self, id: &str) {
        if !self.worker.config.lane_reservations {
            return;
        }
        let lane = self.worker.config.executor.to_string().to_lowercase();
        let released: Result<u64> = async {
            Ok(self
                .worker
                .db
                .get()
                .await?
                .execute(
                    "DELETE FROM seal_lanes.reservations WHERE lane=$1 AND record=$2",
                    &[&lane, &id],
                )
                .await?)
        }
        .await;
        if released.is_err() {
            log(
                "lane reservation release delayed",
                json!({"intent":id,"reason":"lane_storage_unavailable"}),
            );
        }
    }
    async fn remove_deferred(&mut self, id: &str) -> Result<()> {
        self.ensure_database().await?;
        let mut client = self.worker.db.get().await?;
        let tx = client.transaction().await?;
        tx.batch_execute("SET LOCAL statement_timeout='5s'; SET LOCAL lock_timeout='3s'")
            .await?;
        tx.query_one(
            "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
            &[&id],
        )
        .await?;
        tx.execute("DELETE FROM seal_deferred.intents WHERE id=$1 AND chain_id=$2 AND lower(pool)=lower($3) AND lower(executor)=lower($4)",&[&id,&(self.worker.config.chain_id as i64),&self.worker.config.pool.to_string(),&self.worker.config.executor.to_string()]).await?;
        tx.commit().await?;
        Ok(())
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::super::super::{
        crypto,
        storage::db,
        tests::support::{self, MockChain},
    };
    use super::*;
    use alloy::signers::local::Secp256k1Signer;
    use axum::{http::StatusCode, response::IntoResponse};
    use std::{env, fs, path::PathBuf, sync::atomic::Ordering};
    use tokio::task::JoinHandle;

    pub(super) async fn engine_fixture(
        mut config: Config,
        db: deadpool_postgres::Pool,
    ) -> (Engine, Arc<MockChain>, JoinHandle<()>, PathBuf) {
        let (rpc, chain, server) = support::mock_for(&config).await;
        let signer = Secp256k1Signer::random();
        config.executor = signer.address();
        support::enable_test_signing(&mut config);
        config.code_hashes = rpc
            .deployment_hashes(&config, &rpc.head(&config).await.unwrap())
            .await
            .unwrap();
        let root =
            env::temp_dir().join(format!("seal-retry-{}", hex::encode(crypto::random_key())));
        journal::private_dir(&root).unwrap();
        let engine = Engine {
            worker: Worker {
                config,
                rpc,
                signer: Some(signer),
                db,
                quote_key: [7; 32],
                submission_key: crate::tests::support::submission_keys(),
                fee_key: crate::tests::support::fee_key(),
            },
            journal: Journal::load(root.join("journal.bin"), [9; 32], "test".into()).unwrap(),
            statuses: Arc::new(RwLock::new(BTreeMap::new())),
            database_ready: false,
            sponsored: None,
            batch_topped_up_at: None,
            root_cooldowns: Default::default(),
            transfers: Transfers::default(),
        };
        (engine, chain, server, root)
    }

    /// A running relayer over a mock chain, for tests of the API in front of it. Returns the
    /// configuration it signs with, and an RPC client of the same chain.
    pub(crate) async fn service_fixture(
        config: Config,
    ) -> (
        Arc<Direct>,
        Config,
        Rpc,
        Arc<MockChain>,
        Vec<JoinHandle<()>>,
        PathBuf,
    ) {
        let pool = db::lazy_pool("postgresql://x:y@127.0.0.1:1/test?sslmode=require").unwrap();
        let (engine, chain, server, root) = engine_fixture(config, pool).await;
        let config = engine.worker.config.clone();
        let rpc = Rpc::at(engine.worker.rpc.url().to_owned()).unwrap();
        let (service, task) = Direct::start(engine.worker, engine.journal);
        (service, config, rpc, chain, vec![server, task], root)
    }

    #[tokio::test]
    async fn one_slot_left_refuses_fresh_intents_before_journaling() {
        let pool = db::lazy_pool("postgresql://x:y@127.0.0.1:1/test?sslmode=require").unwrap();
        let (mut engine, chain, server, root) = engine_fixture(support::config(), pool).await;
        let config = &engine.worker.config;
        let mut quote = support::quote(config, &engine.worker.rpc, "transfer").await;
        let end = now() + 42;
        quote.deadline = end.to_string();
        support::authenticate(&mut quote);
        let request = support::payload(config, &quote);
        chain.head_at(101, end - 12);
        assert!(quote.has_direct_window(now()).unwrap());
        // The local clock still allows signing, but only one chain slot remains.
        let error = engine.submit(request).await.unwrap_err();
        assert_eq!(error.downcast_ref(), Some(&AdmissionError::Invalid));
        assert!(engine.journal.data.records.is_empty());
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 0);
        server.abort();
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn recovery_coalesces_new_heads_without_losing_the_last_notification() {
        let (sender, mut blocks) = tokio::sync::watch::channel(100);
        sender.send(101).unwrap();
        let start = time::Instant::now();
        assert!(next_block(&mut blocks, start).await);
        assert_eq!(time::Instant::now(), start);
        let earliest = start + Duration::from_secs(2);
        sender.send(102).unwrap();
        // A submission wins the select while the recovery branch is waiting.
        assert!(
            time::timeout(Duration::from_secs(1), next_block(&mut blocks, earliest))
                .await
                .is_err()
        );
        sender.send(103).unwrap();
        assert!(next_block(&mut blocks, earliest).await);
        assert_eq!(time::Instant::now(), earliest);
        assert_eq!(*blocks.borrow(), 103);
        assert!(!blocks.has_changed().unwrap());
        drop(sender);
        assert!(!next_block(&mut blocks, earliest).await);
    }

    #[tokio::test]
    async fn a_new_block_reevaluates_deferred_work_before_the_next_tick() {
        let pool = db::lazy_pool("postgresql://x:y@127.0.0.1:1/test?sslmode=require").unwrap();
        let (engine, chain, server, root) = engine_fixture(support::config(), pool).await;
        let request = serde_json::to_value(
            support::direct_fixture(&engine.worker.config, &engine.worker.rpc)
                .await
                .enqueue,
        )
        .unwrap();
        let capability = request["quote"]["id"].as_str().unwrap().to_owned();
        // A transaction of someone else's is pending at the executor's nonce: the intent waits.
        chain.pending_nonce.store(1, Ordering::SeqCst);
        let rpc = engine.worker.rpc.clone();
        let watch = tokio::spawn(rpc.clone().watch_blocks(Duration::from_millis(20)));
        let (service, task) = Direct::start(engine.worker, engine.journal);
        // The watch's first answer, block 100, wakes the engine once with nothing to do.
        time::sleep(Duration::from_millis(200)).await;
        let deferred = service.submit(request).await.unwrap();
        assert_eq!(deferred["reason"], "executor_nonce_gap");
        let state = || async { service.status(&capability).await.unwrap()["state"].clone() };
        // Without a new block, nothing changes before the 15-second tick.
        chain.pending_nonce.store(0, Ordering::SeqCst);
        time::sleep(Duration::from_millis(300)).await;
        assert_eq!(state().await, "queued");
        // The next block clears the gap, and the intent signs at once. (Its broadcast waits for
        // the deferred copy's deletion, and this fixture has no database.)
        chain.block_number.store(101, Ordering::SeqCst);
        let signed = time::timeout(Duration::from_secs(5), async {
            loop {
                if ["signed", "broadcast"].contains(&state().await.as_str().unwrap_or("")) {
                    return;
                }
                time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await;
        assert!(signed.is_ok(), "a new block re-checks deferred work");
        // The metrics view follows at the end of the engine's turn.
        let viewed = time::timeout(Duration::from_secs(2), async {
            while service.view().next_nonce != 1 {
                time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await;
        assert!(viewed.is_ok());
        drop(service);
        task.await.unwrap();
        watch.abort();
        server.abort();
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_new_block_rechecks_unblocked_deferrals_soonest_deadline_first() {
        let record = |deadline: u64, reason: Option<&str>| Record {
            progress: None,
            digest: String::new(),
            state: "deferred".into(),
            deadline,
            nullifiers: vec![],
            request: None,
            signed: None,
            hash: None,
            reason: reason.map(str::to_owned),
            remote: false,
            completed_at: None,
            operation: None,
            follow_up: None,
        };
        let mut data: journal::Data = serde_json::from_value(json!({
            "version":1,"identity":"test","nextNonce":3,"budgets":{},"records":{},"feeNotes":{}
        }))
        .unwrap();
        data.records.extend([
            (
                "transfer".into(),
                record(now() + 900, Some("gas_price_limit")),
            ),
            (
                "rfq".into(),
                record(now() + 120, Some("executor_nonce_gap")),
            ),
            ("new".into(), record(now() + 600, None)),
            ("paused".into(), record(now() + 60, Some("signing_paused"))),
            (
                "broke".into(),
                record(now() + 60, Some("insufficient_balance")),
            ),
        ]);
        let mut done = record(now() + 30, Some("gas_price_limit"));
        done.completed_at = Some(now());
        done.state = "rejected".into();
        data.records.insert("done".into(), done);
        assert_eq!(
            recheck_order(&data),
            VecDeque::from(["rfq".to_owned(), "new".into(), "transfer".into()])
        );
        // While a signed transaction holds the next nonce, each would only defer again on it.
        let mut signed = record(now() + 60, None);
        signed.state = "broadcast".into();
        signed.signed = Some(json!({"nonce":2}));
        data.records.insert("signed".into(), signed);
        assert!(recheck_order(&data).is_empty());
    }

    #[test]
    fn a_nonce_gap_delay_names_an_rpc_failure_as_its_cause() {
        let rpc_failure = anyhow::Error::new(rpc::RpcError {
            method: "eth_getTransactionCount".into(),
            kind: "timeout",
        })
        .context("gap plan");
        assert_eq!(
            gap_delay(&rpc_failure),
            ("rpc_timeout".into(), Some("eth_getTransactionCount".into()))
        );
        assert_eq!(
            gap_delay(&nonce::Delay("executor_pending_nonce").into()),
            ("executor_pending_nonce".into(), None)
        );
        assert_eq!(
            gap_delay(&anyhow::anyhow!("Missing nonce repair")),
            ("nonce_repair_unavailable".into(), None)
        );
    }

    #[tokio::test]
    async fn the_executor_never_calls_the_intent_adapter() {
        let adapter = primitives::Address::repeat_byte(0xAD);
        let mut config = support::config();
        config.intent_adapter = Some(adapter);
        let pool = db::lazy_pool("postgresql://x:y@127.0.0.1:1/test?sslmode=require").unwrap();
        let (mut engine, _chain, server, root) = engine_fixture(config, pool).await;
        let refused = engine
            .sponsor(Sponsored {
                to: adapter,
                value: primitives::U256::ZERO,
                input: vec![1, 2, 3].into(),
            })
            .await
            .unwrap_err();
        assert_eq!(
            refused.downcast_ref::<nonce::Delay>().map(|d| d.0),
            Some("intent_adapter")
        );
        assert!(engine.journal.data.budgets.is_empty());
        fs::remove_dir_all(root).unwrap();
        server.abort();
    }

    const OFFLINE: &str = "postgresql://x:y@127.0.0.1:1/test?sslmode=require";

    /// The root the default test submission of `quote` proves against.
    fn root_of(c: &Config, quote: &crate::domain::quote::Quote) -> primitives::B256 {
        use crate::domain::relay;
        let plain = super::super::super::tests::relay_wire::submission(
            &quote.operation,
            quote,
            c.executor,
            primitives::Address::ZERO,
        );
        let frame = plain.frame();
        let unframed = relay::unframe(&frame).unwrap();
        let deployment = relay::Deployment {
            chain_id: c.chain_id,
            pool: c.pool,
            relayer: c.executor,
            convert_adapter: None,
        };
        relay::check(&unframed, &deployment, false).unwrap()[0].root()
    }

    /// A mined receipt of `hash` that used `gas` at one wei: it cost `gas` wei.
    fn receipt(hash: &str, gas: u64) -> Value {
        json!({"transactionHash":hash,"blockNumber":"0x64","blockHash":format!("0x{}", "aa".repeat(32)),
            "status":"0x1","gasUsed":format!("0x{gas:x}"),"effectiveGasPrice":"0x1"})
    }

    /// A deferred record is kept in the database too; these tests run without one.
    fn local_only(engine: &mut Engine, id: &str) {
        let mut next = engine.journal.data.clone();
        next.records.get_mut(id).unwrap().remote = false;
        engine.journal.commit(next).unwrap();
    }

    fn commit_root(engine: &Engine) -> Sponsored {
        use alloy::sol_types::SolCall;
        Sponsored {
            to: engine.worker.config.pool,
            value: primitives::U256::ZERO,
            input: crate::domain::abi::SealPool::commitRootCall {}
                .abi_encode()
                .into(),
        }
    }

    #[tokio::test]
    async fn unpaid_root_commits_have_their_own_budget_and_cost_what_their_receipts_say() {
        let (mut engine, chain, server, root) =
            engine_fixture(support::config(), db::lazy_pool(OFFLINE).unwrap()).await;
        let day = now() / 86400;
        let first = engine.sponsor(commit_root(&engine)).await.unwrap();
        let charge = engine.journal.data.charges[&format!("{first:#x}")].clone();
        assert!(charge.root_commit && !charge.mined && charge.intent.is_none());
        let reserved = uint(&charge.wei).unwrap();
        // Both budgets reserve the maximum signed cost until the receipt is known.
        assert_eq!(engine.journal.data.budgets[&day.to_string()], charge.wei);
        assert_eq!(root_commit_spend(&engine.journal.data, day), reserved);
        // An unrelated receipt must not change either budget, even after a restart.
        let reopen = || Journal::load(root.join("journal.bin"), [9; 32], "test".into()).unwrap();
        engine.journal = reopen();
        assert_eq!(engine.journal.data.charges[&format!("{first:#x}")], charge);
        chain.receipts.lock().unwrap().insert(
            format!("{first:#x}"),
            receipt(&format!("{:#x}", primitives::B256::ZERO), 10),
        );
        engine.reconcile_charges().await;
        assert_eq!(engine.journal.data.charges[&format!("{first:#x}")], charge);
        // Mined: its receipt replaces both, exactly once, across restarts.
        chain.receipts.lock().unwrap().insert(
            format!("{first:#x}"),
            receipt(&format!("{first:#x}"), 90_000),
        );
        chain.latest_nonce.store(1, Ordering::SeqCst);
        engine.reconcile_charges().await;
        engine.journal = reopen();
        assert!(engine.journal.data.charges[&format!("{first:#x}")].mined);
        engine.reconcile_charges().await;
        let fee = primitives::U256::from(90_000);
        assert_eq!(
            engine.journal.data.budgets[&day.to_string()],
            fee.to_string()
        );
        assert_eq!(root_commit_spend(&engine.journal.data, day), fee);
        // No room for one more: refused before anything is signed.
        engine.worker.config.root_commit_budget_wei =
            (fee + reserved - primitives::U256::from(1)).to_string();
        let refused = engine.sponsor(commit_root(&engine)).await.unwrap_err();
        assert_eq!(
            refused.downcast_ref::<nonce::Delay>().map(|d| d.0),
            Some("root_commit_budget")
        );
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 1);
        assert_eq!(engine.journal.data.next_nonce, 1);
        // Other sponsored calls do not draw on it.
        let other = engine
            .sponsor(Sponsored {
                to: engine.worker.config.pool,
                value: primitives::U256::ZERO,
                input: vec![1, 2, 3].into(),
            })
            .await
            .unwrap();
        assert!(!engine.journal.data.charges[&format!("{other:#x}")].root_commit);
        chain.receipts.lock().unwrap().insert(
            format!("{other:#x}"),
            receipt(&format!("{other:#x}"), 50_000),
        );
        chain.latest_nonce.store(2, Ordering::SeqCst);
        // Once settled slots' fees paid for the first, it no longer counts, and another goes.
        engine
            .batch(BatchCommand::Settled {
                fee_notes: vec![],
                token_fees: vec![],
                memos: vec![],
                root_commits: vec![first],
            })
            .await
            .unwrap();
        assert_eq!(
            root_commit_spend(&engine.journal.data, day),
            primitives::U256::ZERO
        );
        engine.sponsor(commit_root(&engine)).await.unwrap();
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 3);
        // Mined charges no budget needs stay forgotten on restart.
        engine.journal = reopen();
        assert!(
            !engine
                .journal
                .data
                .charges
                .contains_key(&format!("{first:#x}"))
        );
        assert!(
            !engine
                .journal
                .data
                .charges
                .contains_key(&format!("{other:#x}"))
        );
        assert_eq!(
            engine.journal.data.budgets[&day.to_string()],
            (fee + primitives::U256::from(50_000) + reserved).to_string()
        );
        fs::remove_dir_all(root).unwrap();
        server.abort();
    }

    /// A fee swap's budget charge and its reserved tokens are one journal entry.
    #[tokio::test]
    async fn a_swap_keeps_its_charge_and_its_reserved_fees_across_a_restart() {
        use crate::{
            domain::treasury::{GasWallet, Policy},
            storage::journal::earnings::Credit,
        };
        let mut config = support::config();
        let policy = Policy {
            gas_wallet: Some(GasWallet {
                floor_usd: 8,
                target_usd: 15,
                reserve_usd: 3,
                filler_floor_usd: 1,
                filler_target_usd: 3,
            }),
            ..Policy::default()
        };
        let router = policy.router;
        config.treasury = Some(policy);
        let (mut engine, chain, server, root) =
            engine_fixture(config, db::lazy_pool(OFFLINE).unwrap()).await;
        let day = now() / 86400;
        let token = primitives::Address::with_last_byte(5);
        let units = primitives::U256::from;
        let credit = Credit {
            token,
            amount: units(100),
        };
        engine
            .execute(ExecutorCall::Credit(
                primitives::B256::repeat_byte(3),
                credit,
            ))
            .await
            .unwrap();
        let swap = Sponsored {
            to: router,
            value: primitives::U256::ZERO,
            input: vec![1, 2, 3].into(),
        };
        let amounts = Amounts::from([(token, units(60))]);
        let hash = engine
            .execute(ExecutorCall::Send(swap, Some(amounts.clone())))
            .await
            .unwrap();
        let key = format!("{hash:#x}");
        let charge = engine.journal.data.charges[&key].clone();
        let reopen = || Journal::load(root.join("journal.bin"), [9; 32], "test".into()).unwrap();
        engine.journal = reopen();
        let data = &engine.journal.data;
        assert_eq!(data.charges[&key], charge);
        assert_eq!(data.budgets[&day.to_string()], charge.wei);
        let earnings = data.earnings.as_ref().unwrap();
        assert_eq!(earnings.available[&token], units(40));
        let pending = earnings.pending.as_ref().unwrap();
        assert_eq!((pending.hash, &pending.amounts), (hash, &amounts));
        // Its receipt settles the charge and leaves the reservation to the treasury, which
        // resolves it once. A revert returns the tokens and keeps what the gas cost.
        chain
            .receipts
            .lock()
            .unwrap()
            .insert(key.clone(), receipt(&key, 90_000));
        chain.latest_nonce.store(1, Ordering::SeqCst);
        engine.reconcile_charges().await;
        engine
            .execute(ExecutorCall::Resolve(hash, true))
            .await
            .unwrap();
        engine.journal = reopen();
        let data = &engine.journal.data;
        assert_eq!(data.budgets[&day.to_string()], "90000");
        let earnings = data.earnings.as_ref().unwrap();
        assert!(earnings.pending.is_none());
        assert_eq!(earnings.available[&token], units(100));
        assert!(
            engine
                .execute(ExecutorCall::Resolve(hash, true))
                .await
                .is_err()
        );
        fs::remove_dir_all(root).unwrap();
        server.abort();
    }

    #[tokio::test]
    async fn a_new_root_spend_is_signed_only_after_the_relayer_commits_its_root() {
        let (mut engine, chain, server, root) =
            engine_fixture(support::config(), db::lazy_pool(OFFLINE).unwrap()).await;
        let config = engine.worker.config.clone();
        let day = now() / 86400;
        let mut quote = support::quote(&config, &engine.worker.rpc, "transfer").await;
        quote.new_root = true;
        support::authenticate(&mut quote);
        chain.root_unknown.store(true, Ordering::SeqCst);
        *chain.current_root.lock().unwrap() = Some(root_of(&config, &quote));
        let request = support::payload(&config, &quote);
        let id = journal::id(request["quote"]["id"].as_str().unwrap()).unwrap();
        engine.submit(request).await.unwrap();
        // Accepted, unsigned: the executor's next nonce went to `commitRoot` (#381).
        let record = &engine.journal.data.records[&id];
        assert_eq!(record.state, "deferred");
        assert_eq!(record.reason.as_deref(), Some("root_commit_pending"));
        assert!(record.signed.is_none());
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 1);
        let (commit, charge) = engine.journal.data.charges.first_key_value().unwrap();
        let commit = commit.clone();
        assert!(charge.root_commit && charge.intent.as_deref() == Some(id.as_str()));
        // Unmined, it is not sent again.
        local_only(&mut engine, &id);
        engine.advance(&id, true).await.unwrap();
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 1);
        assert!(engine.journal.data.records[&id].signed.is_none());
        // Mined: the pool knows the root, and the spend is signed against it, at the next nonce.
        chain
            .receipts
            .lock()
            .unwrap()
            .insert(commit.clone(), receipt(&commit, 90_000));
        chain.latest_nonce.store(1, Ordering::SeqCst);
        chain.root_unknown.store(false, Ordering::SeqCst);
        local_only(&mut engine, &id);
        engine.advance(&id, true).await.unwrap();
        let record = engine.journal.data.records[&id].clone();
        assert_eq!(record.state, "broadcast");
        assert_eq!(record.signed.as_ref().unwrap()["nonce"], 1);
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 2);
        // Confirmed: the fee paid for the commit, and the budget keeps what the receipts say.
        engine.reconcile_charges().await;
        let hash = record.hash.clone().unwrap();
        chain
            .receipts
            .lock()
            .unwrap()
            .insert(hash.clone(), receipt(&hash, 100_000));
        engine.advance(&id, true).await.unwrap();
        assert_eq!(engine.journal.data.records[&id].state, "confirmed");
        assert_eq!(
            root_commit_spend(&engine.journal.data, day),
            primitives::U256::ZERO
        );
        assert_eq!(
            engine.journal.data.budgets[&day.to_string()],
            (90_000 + 100_000).to_string()
        );
        fs::remove_dir_all(root).unwrap();
        server.abort();
    }

    #[tokio::test]
    async fn notes_whose_root_a_note_overtook_wait_before_another_new_root_commit() {
        let (mut engine, chain, server, root) =
            engine_fixture(support::config(), db::lazy_pool(OFFLINE).unwrap()).await;
        let config = engine.worker.config.clone();
        let new_root = |quote: &mut crate::domain::quote::Quote| {
            quote.new_root = true;
            support::authenticate(quote);
        };
        let mut quote = support::quote(&config, &engine.worker.rpc, "transfer").await;
        new_root(&mut quote);
        chain.root_unknown.store(true, Ordering::SeqCst);
        *chain.current_root.lock().unwrap() = Some(root_of(&config, &quote));
        let request = support::payload(&config, &quote);
        let id = journal::id(request["quote"]["id"].as_str().unwrap()).unwrap();
        engine.submit(request).await.unwrap();
        let commit = engine.journal.data.charges.keys().next().unwrap().clone();
        // A note landed before the commit: it committed a later root, and the proof's is gone.
        chain
            .receipts
            .lock()
            .unwrap()
            .insert(commit.clone(), receipt(&commit, 200_000));
        chain.latest_nonce.store(1, Ordering::SeqCst);
        *chain.current_root.lock().unwrap() = Some(primitives::B256::repeat_byte(0x77));
        local_only(&mut engine, &id);
        engine.advance(&id, true).await.unwrap();
        let record = &engine.journal.data.records[&id];
        assert_eq!(record.reason.as_deref(), Some("simulation_failed"));
        assert!(record.completed_at.is_some());
        // The same notes under another `newRoot` quote, against the new current root: refused,
        // with no commit sent.
        let mut again = support::quote(&config, &engine.worker.rpc, "transfer").await;
        new_root(&mut again);
        *chain.current_root.lock().unwrap() = Some(root_of(&config, &again));
        let refused = engine
            .submit(support::payload(&config, &again))
            .await
            .unwrap_err();
        assert_eq!(
            refused.downcast_ref::<AdmissionError>(),
            Some(&AdmissionError::SimulationFailed("UnknownRoot"))
        );
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 1);
        // Proved against a root the pool knows, they are signed at once.
        chain.root_unknown.store(false, Ordering::SeqCst);
        let plain = support::quote(&config, &engine.worker.rpc, "transfer").await;
        let status = engine
            .submit(support::payload(&config, &plain))
            .await
            .unwrap();
        assert_eq!(status["state"], "broadcast", "{status}");
        fs::remove_dir_all(root).unwrap();
        server.abort();
    }

    #[tokio::test]
    async fn a_consolidation_goes_once_its_payment_is_included_without_waiting_for_finality() {
        let (mut engine, chain, server, root) =
            engine_fixture(support::config(), db::lazy_pool(OFFLINE).unwrap()).await;
        let quote = support::quote(&engine.worker.config, &engine.worker.rpc, "consolidate").await;
        let deadline: u64 = quote.deadline.parse().unwrap();
        let request =
            serde_json::to_value(support::enqueue(&engine.worker.config, &quote)).unwrap();
        let id = journal::id(request["quote"]["id"].as_str().unwrap()).unwrap();
        assert_eq!(engine.submit(request).await.unwrap()["state"], "broadcast");
        // Ethereum: a receipt is confirmed only once its block is finalized, about 13 minutes
        // after it, past the 600-second deadline the consolidation shares with the quote (#367).
        // The wire vectors bind the test chain: the payment is signed again, as on chain 1.
        engine.worker.config.chain_id = 1;
        chain.chain_id.store(1, Ordering::SeqCst);
        {
            use alloy::{
                consensus::{SignableTransaction, TxEnvelope},
                eips::{Decodable2718, Encodable2718},
                signers::SignerSync,
            };
            let mut next = engine.journal.data.clone();
            let record = next.records.get_mut(&id).unwrap();
            let signed = record.signed.as_mut().unwrap();
            let raw = crypto::decode(signed["raw"].as_str().unwrap()).unwrap();
            let TxEnvelope::Eip1559(tx) = TxEnvelope::decode_2718(&mut raw.as_slice()).unwrap()
            else {
                panic!("an EIP-1559 transaction")
            };
            let mut tx = tx.strip_signature();
            tx.chain_id = 1;
            let signer = engine.worker.signer.as_ref().unwrap();
            let signature = signer.sign_hash_sync(&tx.signature_hash()).unwrap();
            let raw = tx.into_signed(signature).encoded_2718();
            let hash = format!("{:#x}", primitives::keccak256(&raw));
            signed["raw"] = json!(format!("0x{}", hex::encode(&raw)));
            signed["hash"] = json!(hash);
            let mut quote: crate::domain::quote::Quote =
                serde_json::from_value(signed["quote"].clone()).unwrap();
            quote.chain_id = "1".into();
            quote.network_cost.gas_price_source = Some("ethereum-mainnet".into());
            support::authenticate(&mut quote);
            signed["quote"] = serde_json::to_value(&quote).unwrap();
            record.hash = Some(hash);
            engine.journal.commit(next).unwrap();
        }
        chain.confirmed.store(true, Ordering::SeqCst);
        // The finalized head (block 0x63) lags the payment's block (0x64).
        *chain.finalized_nonce.lock().unwrap() = Some(0);
        engine.advance(&id, true).await.unwrap();
        let record = &engine.journal.data.records[&id];
        assert_eq!(record.state, "broadcast");
        assert_eq!(record.follow_up.as_ref().unwrap()["state"], "waiting");
        // The consolidation goes now, within the deadline.
        let sent = chain.broadcasts.load(Ordering::SeqCst);
        chain.latest_nonce.store(1, Ordering::SeqCst);
        engine.follow_ups().await;
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), sent + 1);
        let follow = engine.journal.data.records[&id].follow_up.clone().unwrap();
        assert_eq!(follow["state"], "broadcast");
        assert!(follow["sentAt"].as_u64().unwrap() < deadline);
        // Finality, later, neither resets nor resends it.
        *chain.finalized_nonce.lock().unwrap() = None;
        engine.advance(&id, true).await.unwrap();
        let record = &engine.journal.data.records[&id];
        assert_eq!(record.state, "confirmed");
        assert_eq!(record.follow_up.as_ref().unwrap()["state"], "broadcast");
        engine.follow_ups().await;
        assert_eq!(
            engine.journal.data.records[&id].follow_up.as_ref().unwrap()["state"],
            "confirmed"
        );
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), sent + 1);
        fs::remove_dir_all(root).unwrap();
        server.abort();
    }

    #[tokio::test]
    async fn signed_conflicts_reconcile_finalized_nonces_without_losing_late_receipts() {
        let pool =
            db::lazy_pool("postgresql://test:test@127.0.0.1:1/test?sslmode=require").unwrap();
        let (mut engine, chain, server, root) = engine_fixture(support::config(), pool).await;
        let first = serde_json::to_value(
            support::direct_fixture(&engine.worker.config, &engine.worker.rpc)
                .await
                .enqueue,
        )
        .unwrap();
        let first_id = journal::id(first["quote"]["id"].as_str().unwrap()).unwrap();
        let original = engine.submit(first.clone()).await.unwrap();
        let second = serde_json::to_value(
            support::direct_fixture(&engine.worker.config, &engine.worker.rpc)
                .await
                .enqueue,
        )
        .unwrap();
        let second_id = journal::id(second["quote"]["id"].as_str().unwrap()).unwrap();
        for latest in [0, 1] {
            chain.latest_nonce.store(latest, Ordering::SeqCst);
            *chain.finalized_nonce.lock().unwrap() = Some(0);
            assert_eq!(
                engine
                    .submit(second.clone())
                    .await
                    .unwrap_err()
                    .downcast_ref::<AdmissionError>(),
                Some(&AdmissionError::InputsReserved)
            );
            assert!(!engine.journal.data.records.contains_key(&second_id));
            assert!(
                engine.journal.data.records[&first_id]
                    .completed_at
                    .is_none()
            );
            assert_eq!(engine.journal.data.next_nonce, 1);
        }
        let saved = engine.journal.data.records[&first_id]
            .signed
            .clone()
            .unwrap();
        *chain.balance_wei.lock().unwrap() = Some(saved["cost"].as_str().unwrap().parse().unwrap());
        *chain.finalized_nonce.lock().unwrap() = Some(1);
        let accepted = engine.submit(second.clone()).await.unwrap();
        assert_eq!(
            accepted["state"], "broadcast",
            "A finalized nonce no longer reserves gas or inputs"
        );
        assert_eq!(engine.journal.data.next_nonce, 2);
        let retired = &engine.journal.data.records[&first_id];
        assert_eq!(retired.reason.as_deref(), Some("executor_nonce_consumed"));
        assert!(retired.nullifiers.is_empty());
        assert_eq!(retired.signed.as_ref().unwrap()["raw"], saved["raw"]);
        assert_eq!(retired.signed.as_ref().unwrap()["nonceConsumed"], true);
        assert_eq!(
            recovery_order(&engine.journal.data.records, "", Some(1)).0[0],
            second_id
        );

        engine.journal = Journal::load(root.join("journal.bin"), [9; 32], "test".into()).unwrap();
        let count = chain.broadcasts.load(Ordering::SeqCst);
        engine.advance(&first_id, true).await.unwrap();
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), count);
        let hash = original["transactionHash"].as_str().unwrap();
        chain.receipts.lock().unwrap().insert(hash.into(), json!({"transactionHash":hash,"blockNumber":"0x64","blockHash":format!("0x{}", "aa".repeat(32)),"status":"0x1"}));
        engine.advance(&first_id, true).await.unwrap();
        assert_eq!(engine.journal.data.records[&first_id].state, "confirmed");
        assert!(engine.journal.data.records[&first_id].signed.is_none());
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), count);
        fs::remove_dir_all(root).unwrap();
        server.abort();
    }
    #[tokio::test]
    async fn progress_is_visible_during_submission_and_survives_restart() {
        let pool = db::lazy_pool("postgresql://x:y@127.0.0.1:1/test?sslmode=require").unwrap();
        let (engine, chain, server, root) = engine_fixture(support::config(), pool).await;
        let input = support::direct_fixture(&engine.worker.config, &engine.worker.rpc).await;
        let request = serde_json::to_value(input.enqueue).unwrap();
        let capability = request["quote"]["id"].as_str().unwrap().to_owned();
        let id = journal::id(&capability).unwrap();
        chain.simulation_paused.store(true, Ordering::SeqCst);
        let (service, task) = Direct::start(engine.worker, engine.journal);
        let submitter = service.clone();
        let submit = tokio::spawn(async move { submitter.submit(request).await });
        time::timeout(Duration::from_secs(3), chain.simulation_started.notified())
            .await
            .unwrap();
        let during = service.status(&capability).await.unwrap();
        assert_eq!(
            during["state"], "unknown",
            "Processing is not durable acceptance"
        );
        assert_eq!(during["progress"]["stage"], "simulating");
        let stages: Vec<_> = during["progress"]["history"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["stage"].as_str().unwrap())
            .collect();
        assert_eq!(
            stages,
            ["received", "processing", "picked_up", "simulating"]
        );
        assert!(!submit.is_finished());
        chain.simulation_paused.store(false, Ordering::SeqCst);
        chain.simulation_resume.notify_one();
        let accepted = time::timeout(Duration::from_secs(3), submit)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(accepted["progress"]["stage"], "broadcast");
        task.abort();
        let journal = Journal::load(root.join("journal.bin"), [9; 32], "test".into()).unwrap();
        assert_eq!(journal::status(journal.data.records.get(&id)), accepted);
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 1);
        server.abort();
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn recovery_prioritizes_the_blocking_nonce_over_ids_and_included_transactions() {
        let record = |nonce| Record {
            progress: None,
            digest: String::new(),
            state: "signed".into(),
            deadline: 0,
            nullifiers: vec![],
            request: None,
            signed: Some(json!({"nonce":nonce})),
            hash: None,
            reason: None,
            remote: false,
            completed_at: None,
            operation: None,
            follow_up: None,
        };
        let records = BTreeMap::from([
            ("a".into(), record(4)),
            ("b".into(), record(0)),
            ("z".into(), record(2)),
        ]);
        assert_eq!(recovery_order(&records, "", Some(2)).0, ["z", "a"]);
        assert_eq!(recovery_order(&records, "a", Some(2)).0, ["z", "b"]);
        assert_eq!(recovery_order(&records, "", None).0, ["b", "a"]);
        let mut included = record(3);
        assert!(check_on_block(8453, &included, 4));
        included
            .progress
            .get_or_insert_with(Default::default)
            .advance("confirming", None, None);
        assert!(!check_on_block(8453, &included, 4));
        assert!(check_on_block(8453, &included, 3));
        assert!(check_on_block(1, &included, 4));
        let mut expired = record(3);
        expired.completed_at = Some(now());
        expired.state = "rejected".into();
        assert!(!check_on_block(8453, &expired, 4));
        assert!(check_on_block(8453, &expired, 3));
        let records = BTreeMap::from([("expired".into(), expired)]);
        assert_eq!(recovery_order(&records, "", Some(4)).0, ["expired"]);
    }
    #[tokio::test]
    async fn direct_journal_execution_survives_restart_without_database_or_nonce_replacement() {
        let (rpc, chain, server) = support::mock().await;
        let mut config = support::config();
        let signer = Secp256k1Signer::random();
        config.executor = signer.address();
        chain
            .empty_accounts
            .lock()
            .unwrap()
            .push(config.executor.to_string());
        support::enable_test_signing(&mut config);
        config.code_hashes = rpc
            .deployment_hashes(&config, &rpc.head(&config).await.unwrap())
            .await
            .unwrap();
        let input = support::direct_fixture(&config, &rpc).await;
        let request = serde_json::to_value(input.enqueue).unwrap();
        let root =
            env::temp_dir().join(format!("seal-engine-{}", hex::encode(crypto::random_key())));
        journal::private_dir(&root).unwrap();
        let path = root.join("journal.bin");
        let worker = Worker {
            config,
            rpc,
            signer: Some(signer),
            db: db::lazy_pool("postgresql://test:test@127.0.0.1:1/test?sslmode=require").unwrap(),
            quote_key: [7; 32],
            submission_key: crate::tests::support::submission_keys(),
            fee_key: crate::tests::support::fee_key(),
        };
        let mut engine = Engine {
            worker,
            journal: Journal::load(path.clone(), [9; 32], "test".into()).unwrap(),
            statuses: Arc::new(RwLock::new(BTreeMap::new())),
            database_ready: false,
            sponsored: None,
            batch_topped_up_at: None,
            root_cooldowns: Default::default(),
            transfers: Default::default(),
        };
        for invalid in [
            json!({}),
            {
                let mut expired = request.clone();
                expired["quote"]["deadline"] = json!((now() - 1).to_string());
                expired
            },
            {
                let mut tampered = request.clone();
                tampered["envelope"]["ciphertext"] = json!("changed");
                tampered
            },
        ] {
            let error = engine.submit(invalid).await.unwrap_err();
            let response = AdmissionError::from_execution(error).into_response();
            assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
            assert!(!response.headers().contains_key("retry-after"));
        }
        assert!(engine.journal.data.records.is_empty());
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 0);
        chain.broadcast_unavailable.store(true, Ordering::SeqCst);
        let saved = engine.submit(request.clone()).await.unwrap();
        assert_eq!(
            saved["state"], "signed",
            "A broadcast outage cannot hide durable acceptance"
        );
        assert_eq!(saved["reason"], "broadcast_pending");
        let saved_nonce = engine.journal.data.next_nonce;
        chain.broadcast_unavailable.store(false, Ordering::SeqCst);
        let first = engine.submit(request.clone()).await.unwrap();
        assert_eq!(first["state"], "broadcast");
        assert!(
            first.get("reason").is_none(),
            "Successful recovery clears the retry error"
        );
        assert_eq!(
            engine.journal.data.next_nonce, saved_nonce,
            "Retry must reuse the signed nonce"
        );
        assert_eq!(first["executionState"], "broadcast");
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 1);
        let id = journal::id(request["quote"]["id"].as_str().unwrap()).unwrap();
        let raw = engine.journal.data.records[&id].signed.as_ref().unwrap()["raw"].clone();
        let nonce = engine.journal.data.next_nonce;
        engine.journal = Journal::load(path.clone(), [9; 32], "test".into()).unwrap();
        assert_eq!(engine.submit(request.clone()).await.unwrap(), first);
        assert_eq!(engine.journal.data.next_nonce, nonce);
        assert_eq!(
            engine.journal.data.records[&id].signed.as_ref().unwrap()["raw"],
            raw
        );
        chain.broadcast_unavailable.store(true, Ordering::SeqCst);
        let uncertain = engine.submit(request.clone()).await.unwrap();
        assert_eq!(
            uncertain["executionState"], "broadcast",
            "RPC visibility loss cannot undo a broadcast"
        );
        assert_eq!(uncertain["reason"], "broadcast_pending");
        assert_eq!(engine.journal.data.next_nonce, nonce);
        chain.broadcast_unavailable.store(false, Ordering::SeqCst);
        chain.revert.store(true, Ordering::SeqCst);
        engine.advance(&id, true).await.unwrap();
        let rejected = &engine.journal.data.records[&id];
        assert_eq!(rejected.state, "rejected");
        assert_eq!(rejected.reason.as_deref(), Some("simulation_failed"));
        assert!(rejected.completed_at.is_some());
        assert!(rejected.signed.is_some());
        let reservations = engine.journal.data.budgets.clone();
        let broadcasts = chain.broadcasts.load(Ordering::SeqCst);
        chain.revert.store(false, Ordering::SeqCst);
        engine.journal = Journal::load(path, [9; 32], "test".into()).unwrap();
        engine.advance(&id, true).await.unwrap();
        assert_eq!(engine.journal.data.records[&id].state, "rejected");
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), broadcasts);
        assert_eq!(engine.journal.data.next_nonce, nonce);
        assert_eq!(engine.journal.data.budgets, reservations);
        let mut conflict = request.clone();
        conflict["envelope"]["ciphertext"] = json!("changed");
        assert_eq!(
            engine
                .submit(conflict)
                .await
                .unwrap_err()
                .downcast_ref::<AdmissionError>(),
            Some(&AdmissionError::Conflict)
        );
        chain.confirmed.store(true, Ordering::SeqCst);
        chain.latest_nonce.store(1, Ordering::SeqCst);
        engine.advance(&id, true).await.unwrap();
        assert_eq!(engine.journal.data.records[&id].state, "confirmed");
        assert_eq!(engine.journal.data.fee_notes.len(), 1);
        let count = chain.broadcasts.load(Ordering::SeqCst);
        let completed = engine.submit(request).await.unwrap();
        assert_eq!(completed["state"], "broadcast");
        assert_eq!(completed["executionState"], "confirmed");
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), count);
        engine.worker.config.mode = "simulate".into();
        let simulated = serde_json::to_value(
            support::direct_fixture(&engine.worker.config, &engine.worker.rpc)
                .await
                .enqueue,
        )
        .unwrap();
        let rejected = engine.submit(simulated.clone()).await.unwrap();
        assert_eq!(rejected["state"], "rejected");
        assert_eq!(rejected["error"], "simulation_complete");
        engine.worker.config.mode = "test-subsidy".into();
        assert_eq!(
            engine.submit(simulated).await.unwrap(),
            rejected,
            "A terminal simulation cannot execute after a mode change"
        );
        assert!(
            !engine.database_ready,
            "Immediate execution must not contact PostgreSQL"
        );
        engine.worker.config.daily_budget_wei = "1".into();
        let deferred = serde_json::to_value(
            support::direct_fixture(&engine.worker.config, &engine.worker.rpc)
                .await
                .enqueue,
        )
        .unwrap();
        let queued = engine.submit(deferred.clone()).await.unwrap();
        assert_eq!(
            queued["state"], "queued",
            "An offline deferred database cannot hide local durable acceptance"
        );
        assert_eq!(queued["reason"], "daily_budget");
        engine.worker.config.code_hashes.clear();
        let unavailable = engine.submit(deferred.clone()).await.unwrap();
        assert_eq!(unavailable["state"], "queued");
        assert_eq!(unavailable["reason"], "deployment_unavailable");
        engine.worker.config.code_hashes = engine
            .worker
            .rpc
            .deployment_hashes(
                &engine.worker.config,
                &engine.worker.rpc.head(&engine.worker.config).await.unwrap(),
            )
            .await
            .unwrap();
        // This fixture's offline database never inserted the deferred row.
        // Clear the conservative remote flag to exercise local terminal rejection.
        // Production retains that flag until database deletion is confirmed.
        let deferred_id = journal::id(deferred["quote"]["id"].as_str().unwrap()).unwrap();
        let mut local = engine.journal.data.clone();
        local.records.get_mut(&deferred_id).unwrap().remote = false;
        engine.journal.commit(local).unwrap();
        chain.revert.store(true, Ordering::SeqCst);
        let rejected = engine.submit(deferred.clone()).await.unwrap();
        assert_eq!(rejected["state"], "rejected");
        assert_eq!(rejected["error"], "simulation_failed");
        chain.revert.store(false, Ordering::SeqCst);
        assert_eq!(engine.submit(deferred).await.unwrap(), rejected);
        fs::remove_dir_all(root).unwrap();
        server.abort();
    }

    #[tokio::test]
    async fn a_batch_transaction_is_mined_only_when_confirmed_and_its_nonce_lost_only_later() {
        let pool = db::lazy_pool("postgresql://x:y@127.0.0.1:1/test?sslmode=require").unwrap();
        let mut config = support::config();
        config.confirmations = 2;
        config.max_fee_per_gas_wei = "1000000000000".into();
        config.max_transaction_wei = "1000000000000000000".into();
        config.daily_budget_wei = "1000000000000000000".into();
        let (mut engine, chain, server, root) = engine_fixture(config, pool).await;
        let call = BatchCall {
            to: primitives::Address::with_last_byte(9),
            input: primitives::Bytes::from(vec![1, 2, 3]),
            gas: 100_000,
            max_fee: primitives::U256::from(1_000_000_000u64),
            priority: primitives::U256::from(1),
        };
        let BatchSent::Pending { hash, .. } = engine
            .batch(BatchCommand::Send(call.clone()))
            .await
            .unwrap()
        else {
            panic!("not sent")
        };
        let day = (now() / 86400).to_string();
        let charged = engine.journal.data.budgets[&day].clone();
        // Its receipt is in the head block: one confirmation of the two asked.
        chain.receipts.lock().unwrap().insert(
            format!("{hash:#x}"),
            json!({"blockNumber":"0x64","status":"0x1","gasUsed":"0x5208",
                "effectiveGasPrice":"0x3b9aca00","logs":[]}),
        );
        chain.block_number.store(100, Ordering::SeqCst);
        assert!(matches!(
            engine.batch(BatchCommand::Poll).await.unwrap(),
            BatchSent::Pending {
                confirming: true,
                ..
            }
        ));
        chain.block_number.store(101, Ordering::SeqCst);
        let BatchSent::Mined {
            success,
            input,
            fee_wei,
            ..
        } = engine.batch(BatchCommand::Poll).await.unwrap()
        else {
            panic!("not mined")
        };
        assert!(success);
        assert_eq!(input, primitives::keccak256([1u8, 2, 3]));
        assert_eq!(fee_wei, primitives::U256::from(21_000u64 * 1_000_000_000));
        // The day's budget keeps what its receipt says it cost, not its signing cap (#373).
        assert_ne!(charged, fee_wei.to_string());
        assert_eq!(engine.journal.data.budgets[&day], fee_wei.to_string());
        engine.batch(BatchCommand::Finish(hash)).await.unwrap();

        // The next one: its nonce is past, and no receipt of it shows. One poll is not enough
        // to call it lost: an endpoint may not have caught up.
        chain.latest_nonce.store(1, Ordering::SeqCst);
        chain.pending_nonce.store(1, Ordering::SeqCst);
        let BatchSent::Pending { .. } = engine.batch(BatchCommand::Send(call)).await.unwrap()
        else {
            panic!("not sent")
        };
        chain.latest_nonce.store(2, Ordering::SeqCst);
        chain.pending_nonce.store(2, Ordering::SeqCst);
        assert!(matches!(
            engine.batch(BatchCommand::Poll).await.unwrap(),
            BatchSent::Pending { .. }
        ));
        assert!(engine.journal.data.batch.as_ref().unwrap()["takenAt"].is_u64());
        fs::remove_dir_all(root).unwrap();
        server.abort();
    }
}

#[cfg(test)]
mod database_tests {
    use super::super::super::{
        crypto,
        domain::quote::Quote,
        storage::db,
        tests::{postgres::Database, support},
    };
    use super::*;
    use alloy::{
        consensus::{Transaction, TxEnvelope},
        eips::Decodable2718,
        primitives::U256,
        signers::local::Secp256k1Signer,
    };
    use std::{fs, sync::atomic::Ordering};

    async fn request(config: &Config, rpc: &Rpc) -> Value {
        serde_json::to_value(support::direct_fixture(config, rpc).await.enqueue).unwrap()
    }

    #[tokio::test]
    #[ignore = "Starts disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
    async fn stale_withdrawal_waits_unsigned_then_rechecks_the_same_request() {
        let database = Database::start();
        let mut config = support::config();
        config.chain_id = 8453;
        config.gas_price_oracle = Some(
            "0x0000000000000000000000000000000000000702"
                .parse()
                .unwrap(),
        );
        config.sequencer_uptime_feed = Some(
            "0x0000000000000000000000000000000000000703"
                .parse()
                .unwrap(),
        );
        let (mut engine, chain, server, root) =
            tests::engine_fixture(config, database.pool()).await;
        let config = &engine.worker.config;
        let quote = support::quote(config, &engine.worker.rpc, "withdraw").await;
        let request = serde_json::to_value(support::enqueue(config, &quote)).unwrap();
        let id = journal::id(&quote.id).unwrap();
        chain.signing_lag.store(21, Ordering::SeqCst);
        let queued = engine.submit(request.clone()).await.unwrap();
        assert_eq!(queued["state"], "queued");
        assert_eq!(queued["reason"], "stale_signing_snapshot");
        let saved = &engine.journal.data.records[&id];
        assert_eq!(saved.request.as_ref(), Some(&request));
        assert!(saved.signed.is_none());
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 0);

        chain.block_number.store(121, Ordering::SeqCst);
        chain.signing_lag.store(10, Ordering::SeqCst);
        engine.advance_saved(&id, true).await;
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 1);
        assert_eq!(engine.journal.data.next_nonce, 1);
        engine.worker.db.close();
        fs::remove_dir_all(root).unwrap();
        server.abort();
    }

    /// Lanes reserve the same key for a note whatever their own submission keys, and a lane
    /// without its database signs nothing: it cannot know another lane does not hold the notes.
    #[tokio::test]
    async fn a_lane_without_its_database_signs_nothing() {
        let mut config = support::config();
        config.lane_reservations = true;
        let offline =
            db::lazy_pool("postgresql://test:test@127.0.0.1:1/test?sslmode=require").unwrap();
        let (mut engine, chain, server, root) = tests::engine_fixture(config, offline).await;
        let request = request(&engine.worker.config, &engine.worker.rpc).await;
        let error = engine.submit(request).await.unwrap_err();
        assert_eq!(
            error.downcast_ref::<AdmissionError>(),
            Some(&AdmissionError::StorageUnavailable)
        );
        assert!(
            engine
                .journal
                .data
                .records
                .values()
                .all(|record| record.signed.is_none())
        );
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 0);
        // The key depends on the chain, pool and note only.
        let note = [5u8; 32];
        let mut other_lane = engine.worker.config.clone();
        other_lane.executor = primitives::Address::repeat_byte(9);
        other_lane.submission_key = crypto::SubmissionKeys::new(&[18; 32]).public().prefixed();
        assert_eq!(
            worker::lane_key(&engine.worker.config, &note),
            worker::lane_key(&other_lane, &note)
        );
        other_lane.pool = primitives::Address::repeat_byte(8);
        assert_ne!(
            worker::lane_key(&engine.worker.config, &note),
            worker::lane_key(&other_lane, &note)
        );
        fs::remove_dir_all(root).unwrap();
        server.abort();
    }

    /// Two lanes share one database: the second cannot sign a spend of notes the first signed
    /// for, until the first's record ends and releases them. A lane re-reserves its own record,
    /// as after a restart, and takes over a reservation that expired.
    #[tokio::test]
    #[ignore = "Starts disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
    async fn executor_lanes_never_both_sign_spends_of_one_note() {
        let database = Database::start();
        let mut config = support::config();
        config.lane_reservations = true;
        let (mut first, first_chain, first_server, first_root) =
            tests::engine_fixture(config.clone(), database.pool()).await;
        let (mut second, second_chain, second_server, second_root) =
            tests::engine_fixture(config, database.pool()).await;
        assert_ne!(first.worker.config.executor, second.worker.config.executor);
        let request_one = request(&first.worker.config, &first.worker.rpc).await;
        let id = journal::id(request_one["quote"]["id"].as_str().unwrap()).unwrap();
        let signed = first.submit(request_one).await.unwrap();
        assert!(first.journal.data.records[&id].signed.is_some(), "{signed}");
        let request_two = request(&second.worker.config, &second.worker.rpc).await;
        let error = second.submit(request_two.clone()).await.unwrap_err();
        assert_eq!(
            error.downcast_ref::<AdmissionError>(),
            Some(&AdmissionError::InputsReserved)
        );
        assert_eq!(second_chain.broadcasts.load(Ordering::SeqCst), 0);
        // The same lane may reserve its own record again.
        let keys: Vec<String> = serde_json::from_value(
            first.journal.data.records[&id].signed.as_ref().unwrap()["laneKeys"].clone(),
        )
        .unwrap();
        assert!(!keys.is_empty());
        first.reserve_lanes(&id, &keys, now() + 600).await.unwrap();
        // Once the first lane's record ends, its notes are free.
        let record = first.journal.data.records[&id].clone();
        first.finish(&id, record, "expired").await.unwrap();
        let client = database.pool().get().await.unwrap();
        assert_eq!(
            client
                .query_one("SELECT count(*) FROM seal_lanes.reservations", &[])
                .await
                .unwrap()
                .get::<_, i64>(0),
            0
        );
        let id_two = journal::id(request_two["quote"]["id"].as_str().unwrap()).unwrap();
        second.submit(request_two).await.unwrap();
        assert!(second.journal.data.records[&id_two].signed.is_some());
        // A reservation past its expiry is taken over by the lane that asks.
        client
            .execute("UPDATE seal_lanes.reservations SET expires_at=1", &[])
            .await
            .unwrap();
        first.reserve_lanes(&id, &keys, now() + 600).await.unwrap();
        assert!(
            second
                .reserve_lanes(&id_two, &keys, now() + 600)
                .await
                .is_err()
        );
        drop(client);
        let _ = first_chain;
        for root in [first_root, second_root] {
            fs::remove_dir_all(root).unwrap();
        }
        first_server.abort();
        second_server.abort();
    }

    #[tokio::test]
    #[ignore = "Starts disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
    async fn a_confirmed_payment_keeps_its_memo_then_sends_the_consolidation_it_paid_for() {
        use crate::storage::delivery::{self, Store};
        let database = Database::start();
        let pool = database.pool();
        pool.get()
            .await
            .unwrap()
            .batch_execute(delivery::SCHEMA)
            .await
            .unwrap();
        let store = Store { pool: pool.clone() };
        let (mut engine, chain, server, root) =
            tests::engine_fixture(support::config(), pool).await;
        assert!(engine.transfers.set(store.clone()).is_ok());
        let quote = support::quote(&engine.worker.config, &engine.worker.rpc, "consolidate").await;
        let enqueue = support::enqueue(&engine.worker.config, &quote);
        let memo_of = |index: usize| {
            let frame = super::super::super::tests::relay_wire::submission(
                &quote.operation,
                &quote,
                engine.worker.config.executor,
                primitives::Address::ZERO,
            );
            let attachment = match &frame.submission.request.actions[index] {
                crate::domain::relay::Action::Transact(action) => action.memo,
                crate::domain::relay::Action::Consolidate(action) => action.memo,
            };
            frame.attachments[attachment].clone()
        };
        let (payment, merge) = (memo_of(0), memo_of(1));
        let request = serde_json::to_value(enqueue).unwrap();
        let id = journal::id(request["quote"]["id"].as_str().unwrap()).unwrap();
        assert_eq!(engine.submit(request).await.unwrap()["state"], "broadcast");
        let stored = |memo: Vec<u8>| {
            let store = store.clone();
            async move {
                for _ in 0..50 {
                    if store
                        .get(primitives::keccak256(&memo), now())
                        .await
                        .unwrap()
                        .is_some()
                    {
                        return true;
                    }
                    time::sleep(Duration::from_millis(100)).await;
                }
                false
            }
        };
        // Nothing is stored before the payment is mined.
        assert!(
            store
                .get(primitives::keccak256(&payment), now())
                .await
                .unwrap()
                .is_none()
        );
        chain.confirmed.store(true, Ordering::SeqCst);
        engine.advance(&id, true).await.unwrap();
        let record = &engine.journal.data.records[&id];
        assert_eq!(record.state, "confirmed");
        assert_eq!(record.follow_up.as_ref().unwrap()["state"], "waiting");
        assert!(stored(payment).await);
        // The fee note is the quote's, in the form the wallet imports.
        let (commitment, row) = engine.journal.data.fee_notes.iter().next().unwrap();
        let row: Value = serde_json::from_str(row).unwrap();
        assert_eq!(
            hex::encode(support::fee_key().row_commitment(&row).unwrap()),
            *commitment
        );
        // The consolidation goes next, as its own transaction, and its memo once it is mined.
        let sent = chain.broadcasts.load(Ordering::SeqCst);
        // The payment's nonce is mined: the executor's lane is free.
        chain.latest_nonce.store(1, Ordering::SeqCst);
        engine.follow_ups().await;
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), sent + 1);
        let follow = engine.journal.data.records[&id].follow_up.clone().unwrap();
        assert_eq!(follow["state"], "broadcast");
        assert_eq!(
            journal::status(engine.journal.data.records.get(&id))["followUp"]["kind"],
            "consolidate"
        );
        engine.follow_ups().await;
        assert_eq!(
            engine.journal.data.records[&id].follow_up.as_ref().unwrap()["state"],
            "confirmed"
        );
        assert!(stored(merge).await);
        fs::remove_dir_all(root).unwrap();
        server.abort();
    }

    #[tokio::test]
    #[ignore = "Starts disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
    async fn fresh_request_supersedes_only_validated_unsigned_work_and_survives_restart() {
        let database = Database::start();
        let (mut engine, chain, server, root) =
            tests::engine_fixture(support::config(), database.pool()).await;
        engine.worker.config.daily_budget_wei = "1".into();
        let first = request(&engine.worker.config, &engine.worker.rpc).await;
        let first_id = journal::id(first["quote"]["id"].as_str().unwrap()).unwrap();
        assert_eq!(
            engine.submit(first.clone()).await.unwrap()["state"],
            "queued"
        );
        let second = request(&engine.worker.config, &engine.worker.rpc).await;
        let second_id = journal::id(second["quote"]["id"].as_str().unwrap()).unwrap();
        let snapshot = serde_json::to_value(&engine.journal.data).unwrap();
        chain.revert.store(true, Ordering::SeqCst);
        assert!(matches!(
            engine
                .submit(second.clone())
                .await
                .unwrap_err()
                .downcast_ref::<AdmissionError>(),
            Some(AdmissionError::SimulationFailed(_))
        ));
        chain.revert.store(false, Ordering::SeqCst);
        assert_eq!(
            serde_json::to_value(&engine.journal.data).unwrap(),
            snapshot
        );

        // The same request at the same hash still has the original verdict,
        // even if the test provider has switched back to answering success.
        let cached = engine.submit(second.clone()).await.unwrap_err();
        assert_eq!(
            cached.downcast_ref::<AdmissionError>(),
            Some(&AdmissionError::SimulationFailed("InvalidProof"))
        );
        assert_eq!(
            serde_json::to_value(&engine.journal.data).unwrap(),
            snapshot
        );
        // Move to a new block before exercising the recovery path.
        chain.block_number.store(101, Ordering::SeqCst);
        chain.reorg.store(true, Ordering::SeqCst);
        // A backup deletion failure cannot retire the old owner or accept the
        // replacement. Retrying the same ciphertext succeeds after recovery.
        let online = engine.worker.db.clone();
        engine.worker.db =
            db::lazy_pool("postgresql://test:test@127.0.0.1:1/test?sslmode=require").unwrap();
        assert_eq!(
            engine
                .submit(second.clone())
                .await
                .unwrap_err()
                .downcast_ref::<AdmissionError>(),
            Some(&AdmissionError::StorageUnavailable)
        );
        assert_eq!(
            serde_json::to_value(&engine.journal.data).unwrap(),
            snapshot
        );
        engine.worker.db = online;

        assert_eq!(
            engine.submit(second.clone()).await.unwrap()["state"],
            "queued"
        );
        assert_eq!(
            engine.journal.data.records[&first_id].reason.as_deref(),
            Some("superseded")
        );
        let retired = &engine.journal.data.records[&first_id];
        assert!(retired.completed_at.is_some());
        assert!(retired.request.is_none());
        assert!(!retired.nullifiers.is_empty());
        assert_eq!(
            retired.nullifiers,
            engine.journal.data.records[&second_id].nullifiers
        );
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 0);
        let client = engine.worker.db.get().await.unwrap();
        let rows = client
            .query("SELECT id FROM seal_deferred.intents", &[])
            .await
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].get::<_, String>(0), second_id);

        engine.journal = Journal::load(root.join("journal.bin"), [9; 32], "test".into()).unwrap();
        assert_eq!(engine.submit(first).await.unwrap()["error"], "superseded");
        // The first replacement already counts. Three more can take ownership of
        // these inputs; the next must leave the last accepted request recoverable.
        let mut current = second;
        for _ in 0..3 {
            current = request(&engine.worker.config, &engine.worker.rpc).await;
            assert_eq!(
                engine.submit(current.clone()).await.unwrap()["state"],
                "queued"
            );
        }
        engine.journal = Journal::load(root.join("journal.bin"), [9; 32], "test".into()).unwrap();
        let before = serde_json::to_value(&engine.journal.data).unwrap();
        let excess = request(&engine.worker.config, &engine.worker.rpc).await;
        assert_eq!(
            engine
                .submit(excess)
                .await
                .unwrap_err()
                .downcast_ref::<AdmissionError>(),
            Some(&AdmissionError::Conflict)
        );
        assert_eq!(serde_json::to_value(&engine.journal.data).unwrap(), before);
        let current_id = journal::id(current["quote"]["id"].as_str().unwrap()).unwrap();
        let rows = client
            .query("SELECT id FROM seal_deferred.intents", &[])
            .await
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].get::<_, String>(0), current_id);
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 0);
        engine.worker.config.daily_budget_wei = "20000000".into();
        assert_eq!(
            engine.submit(current.clone()).await.unwrap()["state"],
            "broadcast"
        );
        assert_eq!(
            engine.journal.data.records[&current_id]
                .signed
                .as_ref()
                .unwrap()["quote"],
            current["quote"]
        );
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 1);
        assert_eq!(engine.journal.data.next_nonce, 1);
        assert!(
            client
                .query("SELECT id FROM seal_deferred.intents", &[])
                .await
                .unwrap()
                .is_empty()
        );
        engine.worker.db.close();
        fs::remove_dir_all(root).unwrap();
        server.abort();
    }

    #[tokio::test]
    #[ignore = "Starts disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
    async fn deferred_intent_replays_after_restart_with_measured_sepolia_budget() {
        let database = Database::start();
        let (rpc, chain, server) = support::mock().await;
        let mut config = support::config();
        config.chain_id = 11155111;
        chain.chain_id.store(config.chain_id, Ordering::SeqCst);
        for asset in config.assets.values_mut() {
            asset.symbol = Some("WETH".into());
        }
        let signer = Secp256k1Signer::random();
        config.executor = signer.address();
        support::enable_test_signing(&mut config);
        config.max_transaction_wei = "100000000".into();
        config.daily_budget_wei = "200000000".into();
        config.gas_headroom_bps = 12500;
        config.code_hashes = rpc
            .deployment_hashes(&config, &rpc.head(&config).await.unwrap())
            .await
            .unwrap();
        let request = request(&config, &rpc).await;
        let quote: Quote = serde_json::from_value(request["quote"].clone()).unwrap();
        let id = journal::id(&quote.id).unwrap();
        let path = database.root.join("journal.bin");
        let worker = Worker {
            config,
            rpc,
            signer: Some(signer),
            db: database.pool(),
            quote_key: [7; 32],
            submission_key: crate::tests::support::submission_keys(),
            fee_key: crate::tests::support::fee_key(),
        };
        let mut engine = Engine {
            worker,
            journal: Journal::load(path.clone(), [9; 32], "test".into()).unwrap(),
            statuses: Arc::new(RwLock::new(BTreeMap::new())),
            database_ready: false,
            sponsored: None,
            batch_topped_up_at: None,
            root_cooldowns: Default::default(),
            transfers: Default::default(),
        };
        // Above the old one-million budget and within the measured Sepolia envelope.
        chain.estimate.store(1_200_000, Ordering::SeqCst);
        let queued = engine.submit(request.clone()).await.unwrap();
        assert_eq!(queued["state"], "queued");
        assert_eq!(queued["reason"], "gas_limit");
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 0);
        engine.journal = Journal::load(path, [9; 32], "test".into()).unwrap();
        assert_eq!(
            engine.journal.data.records[&id].request.as_ref(),
            Some(&request)
        );
        engine.worker.config.apply_sepolia_policy();
        engine.worker.config.validate().unwrap();
        assert_eq!(engine.worker.config.action_gas["transfer"], 9_000_000);
        assert!(engine.worker.config.subsidize_testnet_gas);
        let refreshed_quote = Quote::issue(
            &engine.worker.config,
            &engine.worker.rpc,
            &[7; 32],
            "transfer",
            quote.fee_position,
        )
        .await
        .unwrap();
        // The transfer and its eighth of the fee claim, from 1M gas each to Ethereum mainnet's
        // budgets, which Sepolia's fees charge; it signs within Sepolia's floors.
        let claim = engine.worker.config.claim_gas().0;
        assert_eq!(claim, 6_000_000);
        assert_eq!(refreshed_quote.network_cost.gas, Some(6_000_000));
        assert_eq!(engine.worker.config.fee_claim_gas, 9_500_000);
        assert_eq!(
            uint(&refreshed_quote.network_cost.execution_wei).unwrap()
                * U256::from(8 * 1_000_000 + 1_000_000),
            uint(&quote.network_cost.execution_wei).unwrap() * U256::from(8 * 6_000_000 + claim)
        );
        // The periodic retry uses the persisted request, without client resubmission.
        engine.advance(&id, true).await.unwrap();
        let record = &engine.journal.data.records[&id];
        assert_eq!(record.state, "broadcast");
        assert!(!record.remote);
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 1);
        assert_eq!(record.signed.as_ref().unwrap()["quote"], request["quote"]);
        let raw = crypto::decode(record.signed.as_ref().unwrap()["raw"].as_str().unwrap()).unwrap();

        let tx = TxEnvelope::decode_2718(&mut raw.as_slice()).unwrap();
        assert_eq!(tx.gas_limit(), 1_500_000);
        let client = engine.worker.db.get().await.unwrap();
        assert_eq!(
            client
                .query_one("SELECT count(*) FROM seal_deferred.intents", &[])
                .await
                .unwrap()
                .get::<_, i64>(0),
            0
        );
        engine.worker.db.close();
        server.abort();
    }
    #[tokio::test]
    #[ignore = "Starts disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
    async fn unprofitable_saved_intent_is_sponsored_after_restart_without_resubmission() {
        let database = Database::start();
        let (rpc, chain, server) = support::mock().await;
        let mut config = support::config();
        let signer = Secp256k1Signer::random();
        config.executor = signer.address();
        config.chain_id = 11155111;
        chain.chain_id.store(config.chain_id, Ordering::SeqCst);
        for asset in config.assets.values_mut() {
            asset.symbol = Some("WETH".into());
        }
        config.code_hashes = rpc
            .deployment_hashes(&config, &rpc.head(&config).await.unwrap())
            .await
            .unwrap();
        // Fixed original fee and proof, issued before the worker's policy changes.
        let request = request(&config, &rpc).await;
        let id = journal::id(request["quote"]["id"].as_str().unwrap()).unwrap();
        // Native-valued fee of ten wei is below gas cost; no external price feeds.
        config.mode = "profitable".into();
        config.validate().unwrap();
        let path = database.root.join("journal.bin");
        let worker = Worker {
            config,
            rpc,
            signer: Some(signer),
            db: database.pool(),
            quote_key: [7; 32],
            submission_key: crate::tests::support::submission_keys(),
            fee_key: crate::tests::support::fee_key(),
        };
        let mut engine = Engine {
            worker,
            journal: Journal::load(path.clone(), [9; 32], "test".into()).unwrap(),
            statuses: Arc::new(RwLock::new(BTreeMap::new())),
            database_ready: false,
            sponsored: None,
            batch_topped_up_at: None,
            root_cooldowns: Default::default(),
            transfers: Default::default(),
        };
        let queued = engine.submit(request.clone()).await.unwrap();
        assert_eq!(queued["state"], "queued");
        assert_eq!(queued["reason"], "not_profitable_or_pricing_unavailable");
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 0);
        engine.journal = Journal::load(path.clone(), [9; 32], "test".into()).unwrap();
        assert_eq!(
            engine.journal.data.records[&id].request.as_ref(),
            Some(&request)
        );
        engine.worker.config.mode = "test-subsidy".into();
        engine.worker.config.subsidize_testnet_gas = true;
        engine.worker.config.validate().unwrap();
        engine.advance(&id, true).await.unwrap();
        let record = &engine.journal.data.records[&id];
        assert_eq!(record.state, "broadcast");
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 1);
        assert_eq!(record.signed.as_ref().unwrap()["quote"], request["quote"]);
        assert_eq!(record.signed.as_ref().unwrap()["quote"]["fee"], "10");
        assert!(!record.remote);
        let client = engine.worker.db.get().await.unwrap();
        assert_eq!(
            client
                .query_one("SELECT count(*) FROM seal_deferred.intents", &[])
                .await
                .unwrap()
                .get::<_, i64>(0),
            0
        );
        // A second restart replays exact signed bytes and does not charge the budget twice.
        let signed = record.signed.clone();
        let budgets = engine.journal.data.budgets.clone();
        engine.journal = Journal::load(path, [9; 32], "test".into()).unwrap();
        engine.advance(&id, true).await.unwrap();
        assert_eq!(engine.journal.data.records[&id].signed, signed);
        assert_eq!(engine.journal.data.budgets, budgets);
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 2);
        engine.worker.db.close();
        server.abort();
    }
    #[tokio::test]
    #[ignore = "Starts disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
    async fn deferred_intents_survive_economic_and_rpc_failures_until_rejection_or_expiry_then_accept_next()
     {
        let database = Database::start();
        for outcome in ["contract", "expired", "one_slot"] {
            let (rpc, chain, server) = support::mock().await;
            let mut config = support::config();
            let signer = Secp256k1Signer::random();
            config.executor = signer.address();
            config.mode = "profitable".into();
            config.code_hashes = rpc
                .deployment_hashes(&config, &rpc.head(&config).await.unwrap())
                .await
                .unwrap();
            let mut quote = support::quote(&config, &rpc, "transfer").await;
            let end = now() + 42;
            if outcome == "one_slot" {
                quote.deadline = end.to_string();
                support::authenticate(&mut quote);
            }
            let request = support::payload(&config, &quote);
            let id = journal::id(&quote.id).unwrap();
            let path = database.root.join(format!("{outcome}.journal"));
            let worker = Worker {
                config,
                rpc,
                signer: Some(signer),
                db: database.pool(),
                quote_key: [7; 32],
                submission_key: crate::tests::support::submission_keys(),
                fee_key: crate::tests::support::fee_key(),
            };
            let mut engine = Engine {
                worker,
                journal: Journal::load(path.clone(), [9; 32], outcome.into()).unwrap(),
                statuses: Arc::new(RwLock::new(BTreeMap::new())),
                database_ready: false,
                sponsored: None,
                batch_topped_up_at: None,
                root_cooldowns: Default::default(),
                transfers: Default::default(),
            };
            let queued = engine.submit(request).await.unwrap();
            assert_eq!(queued["reason"], "not_profitable_or_pricing_unavailable");
            engine.advance(&id, true).await.unwrap();
            assert_eq!(engine.journal.data.records[&id].state, "deferred");
            chain.simulation_unavailable.store(true, Ordering::SeqCst);
            engine.advance_saved(&id, true).await;
            assert_eq!(engine.journal.data.records[&id].state, "deferred");
            let revision = engine.journal.data.records[&id]
                .progress
                .as_ref()
                .unwrap()
                .revision;
            engine.advance_saved(&id, true).await;
            let repeated = &engine.journal.data.records[&id];
            assert_eq!(repeated.progress.as_ref().unwrap().stage, "deferred");
            assert!(
                repeated.progress.as_ref().unwrap().revision > revision,
                "A repeated failure must not roll back the live attempt's revision"
            );
            let client = engine.worker.db.get().await.unwrap();
            assert_eq!(
                client
                    .query_one(
                        "SELECT count(*) FROM seal_deferred.intents WHERE id=$1",
                        &[&id]
                    )
                    .await
                    .unwrap()
                    .get::<_, i64>(0),
                1
            );
            chain.simulation_unavailable.store(false, Ordering::SeqCst);
            if outcome == "expired" {
                let mut data = engine.journal.data.clone();
                data.records.get_mut(&id).unwrap().deadline = now() - 1;
                engine.journal.commit(data).unwrap();
            } else if outcome == "one_slot" {
                chain.head_at(101, end - 12);
                assert!(quote.has_direct_window(now()).unwrap());
            } else {
                chain.revert.store(true, Ordering::SeqCst);
            }
            engine.journal = Journal::load(path, [9; 32], outcome.into()).unwrap();
            engine.advance(&id, true).await.unwrap();
            let first = &engine.journal.data.records[&id];
            assert_eq!(first.state, "rejected");
            assert_eq!(
                first.reason.as_deref(),
                Some(if outcome == "contract" {
                    "simulation_failed"
                } else {
                    "expired"
                })
            );
            assert!(!first.needs_recovery());
            assert!(first.request.is_none());
            assert!(first.nullifiers.is_empty());
            assert_eq!(
                client
                    .query_one(
                        "SELECT count(*) FROM seal_deferred.intents WHERE id=$1",
                        &[&id]
                    )
                    .await
                    .unwrap()
                    .get::<_, i64>(0),
                0
            );
            assert_eq!(engine.journal.data.next_nonce, 0);
            chain.revert.store(false, Ordering::SeqCst);
            support::enable_test_signing(&mut engine.worker.config);
            let second = serde_json::to_value(
                support::direct_fixture(&engine.worker.config, &engine.worker.rpc)
                    .await
                    .enqueue,
            )
            .unwrap();
            let second_id = journal::id(second["quote"]["id"].as_str().unwrap()).unwrap();
            assert_ne!(second_id, id);
            let accepted = engine.submit(second).await.unwrap();
            assert_eq!(accepted["state"], "broadcast");
            assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 1);
            assert_eq!(engine.journal.data.next_nonce, 1);
            chain.confirmed.store(true, Ordering::SeqCst);
            engine.advance(&second_id, true).await.unwrap();
            assert_eq!(engine.journal.data.records[&second_id].state, "confirmed");
            engine.worker.db.close();
            server.abort();
        }
    }
    #[tokio::test]
    #[ignore = "Starts disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
    async fn direct_deferred_intent_promotes_only_after_database_deletion() {
        let database = Database::start();
        let (rpc, _, server) = support::mock().await;
        let mut config = support::config();
        let signer = Secp256k1Signer::random();
        config.executor = signer.address();
        support::enable_test_signing(&mut config);
        config.daily_budget_wei = "1".into();
        config.code_hashes = rpc
            .deployment_hashes(&config, &rpc.head(&config).await.unwrap())
            .await
            .unwrap();
        let request =
            serde_json::to_value(support::direct_fixture(&config, &rpc).await.enqueue).unwrap();
        let worker = Worker {
            config,
            rpc,
            signer: Some(signer),
            db: database.pool(),
            quote_key: [7; 32],
            submission_key: crate::tests::support::submission_keys(),
            fee_key: crate::tests::support::fee_key(),
        };
        let mut engine = Engine {
            worker,
            journal: Journal::load(database.root.join("journal.bin"), [9; 32], "test".into())
                .unwrap(),
            statuses: Arc::new(RwLock::new(BTreeMap::new())),
            database_ready: false,
            sponsored: None,
            batch_topped_up_at: None,
            root_cooldowns: Default::default(),
            transfers: Default::default(),
        };
        let result = engine.submit(request.clone()).await.unwrap();
        assert_eq!(result["state"], "queued");
        let id = journal::id(request["quote"]["id"].as_str().unwrap()).unwrap();
        let client = engine.worker.db.get().await.unwrap();
        let row = client
            .query_one(
                "SELECT envelope,reason FROM seal_deferred.intents WHERE id=$1",
                &[&id],
            )
            .await
            .unwrap();
        assert_eq!(row.get::<_, Value>(0), request["envelope"]);
        assert_eq!(row.get::<_, String>(1), "daily_budget");
        engine.worker.config.daily_budget_wei = "20000000".into();
        engine.advance(&id, true).await.unwrap();
        assert_eq!(engine.journal.data.records[&id].state, "broadcast");
        assert!(!engine.journal.data.records[&id].remote);
        assert_eq!(
            client
                .query_one("SELECT count(*) FROM seal_deferred.intents", &[])
                .await
                .unwrap()
                .get::<_, i64>(0),
            0
        );
        engine.worker.db.close();
        server.abort();
    }
}

#[cfg(test)]
mod log_tests {
    use super::level;

    #[test]
    fn events_that_did_not_go_as_intended_are_warnings() {
        for event in [
            "intent rejected",
            "transaction rejected",
            "book_sweep_failed",
            "solver_funding_skipped",
            "nonce gap repair delayed",
            "wallet balance unavailable",
            "solver_off",
            "deferred storage retry pending",
            "mirror process stopped; restarting",
        ] {
            assert_eq!(level(event), "warn", "{event}");
        }
        for event in [
            "intent received",
            "transaction signed",
            "transaction confirmed",
            "intent retry received",
            "summary",
            "solver_funded",
            "intent_cancel_confirmed",
        ] {
            assert_eq!(level(event), "info", "{event}");
        }
    }
}
