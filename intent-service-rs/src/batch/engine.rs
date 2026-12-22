//! The batch engine: at each block it drops queued slots that can no longer settle, and starts a
//! batch only while its live slots' fees cover the whole route with the margin at the start price
//! (`pricing`).
//!
//! A slot proved against the pool's current, uncommitted root (`newRoot`) needs that root known
//! to the pool when its batch settles, and only the current root can be committed: the next note
//! to land would strand it. So as soon as such a slot is admitted, and again at each block until
//! the pool knows its root, the engine commits that root through the executor (`commit_roots`),
//! once per root, and the slot joins no batch until the pool knows it. The slot's quote priced that commit; a slot that never settles leaves it
//! unpaid, within the executor's per-transaction and daily budgets and `rootCommitBudgetWei`, the
//! day's budget for such unpaid commits.
//!
//! A batch goes through its stages, each saved before the next begins, so a restart resumes it:
//! aggregation (`seal-stark aggregate`; a failure returns its slots to the queue, except a slot
//! whose proof no longer checks out), and settlement, one transaction at a time. Before each of the four transactions the engine checks
//! again which slots are still live and pay out, what their fees are worth at the latest block,
//! simulates the transaction, and signs it with a fee cap no higher than the price at which those
//! fees still pay for what is left. The first transaction needs the whole route covered with the
//! margin at the start price; each later one only what is still to be paid, since what was mined
//! is spent either way. Without that cover it waits; once the slots' deadlines leave no room it
//! aborts and releases them, cancelling a transaction stuck unmined.
//!
//! Which slots settled is read from the chain: a slot whose notes were spent into its own outputs
//! (`SealPool.Transact` with its nullifiers and commitments) settled, whoever sent the transaction,
//! and its fee note and memo are kept.

use super::{
    Batch, Settlement, Slot, Stage, Status, Statuses, gas,
    host::{self, Host, Price, Simulated, call},
    pricing::{self, Candidate},
    queue, settlement,
    store::Store,
};
use crate::{
    config::BATCH_SLOTS,
    runtime::{
        direct::{BATCH_CANCEL_GAS, BatchCommand, BatchSent},
        nonce,
    },
};
use alloy::primitives::{B256, U256, keccak256};
use anyhow::{Context, Result};
use serde_json::json;
use std::sync::{
    Mutex,
    atomic::{AtomicBool, AtomicU64, Ordering},
};

/// What the engine assumes a block takes: Ethereum's slot.
pub const BLOCK_SECONDS: u64 = 12;
/// How long a batch transaction waits unmined before its fees are raised.
const BUMP_SECONDS: u64 = 3 * BLOCK_SECONDS;
/// How long a batch's first transaction may wait unmined, its fees too low to raise, before it is
/// cancelled and its slots return to the queue: nothing of the batch was spent yet.
const CANCEL_SECONDS: u64 = 50 * BLOCK_SECONDS;
/// How long settled and finished slots stay in `/relay/status` after a restart.
const STATUS_SECONDS: u64 = 7 * 86400;
/// How long a root commit may stay unmined before another is sent for the same root. The
/// executor sends nothing while one of its transactions is unmined, so a second goes out only once
/// the first was dropped.
const COMMIT_RESEND_SECONDS: u64 = 5 * BLOCK_SECONDS;
/// Failed aggregations a slot whose proof still checks out sits through before it is released.
const MAX_FAILURES: u32 = 2;
/// How long after its deadline a slot released from a certified batch is still looked for on
/// chain.
const WATCH_SECONDS: u64 = 3600;

/// What a step may be signed at (`Engine::caps`).
struct Caps {
    /// The live slots' fees.
    value: U256,
    safe: U256,
    last: U256,
    /// What the batch costs in all at the current price, for the log.
    cost: U256,
}

/// What `GET /relay/batch` answers (`queue::Report`), as the engine last built it.
pub type Report = std::sync::Arc<tokio::sync::RwLock<serde_json::Value>>;

/// How long an aggregation is assumed to take before one was measured.
const AGGREGATION_GUESS_SECONDS: u64 = 300;

pub struct Engine<H> {
    pub host: H,
    pub store: Store,
    pub statuses: Statuses,
    pub report: Report,
    /// The 30-day median base fee's buckets (`gas`).
    gas: Mutex<gas::History>,
    /// The last aggregation's wall time, in seconds; 0 before one.
    aggregation_seconds: AtomicU64,
    /// When the aggregation running now started; 0 when none is.
    aggregating_since: AtomicU64,
    /// The last aggregation was killed for memory: the next keeps every large layer lazy.
    low_memory: AtomicBool,
    /// Why the last root commit waited, so the log names each reason once.
    commit_waits: Mutex<Option<String>>,
}

fn log(message: &'static str, fields: serde_json::Value) {
    crate::runtime::direct::log(message, fields);
}

impl<H: Host> Engine<H> {
    pub fn new(host: H, store: Store, statuses: Statuses) -> Self {
        Self {
            host,
            store,
            statuses,
            report: Report::new(tokio::sync::RwLock::new(queue::off("starting"))),
            gas: Mutex::default(),
            aggregation_seconds: AtomicU64::new(0),
            aggregating_since: AtomicU64::new(0),
            low_memory: AtomicBool::new(false),
            commit_waits: Mutex::default(),
        }
    }

    /// The network the 30-day median samples: the one fees are quoted at.
    fn gas_source(&self) -> &'static str {
        if self.host.config().quotes_mainnet_gas() {
            "ethereum-mainnet"
        } else {
            "chain"
        }
    }

    /// Seconds from a batch's start to its settlement, as the forecast assumes.
    fn aggregation_estimate(&self) -> u64 {
        match self.aggregation_seconds.load(Ordering::Relaxed) {
            0 => AGGREGATION_GUESS_SECONDS,
            seconds => seconds,
        }
    }

    /// Fills `/relay/status` from the store.
    pub async fn load(&self) -> Result<()> {
        let since = self.host.now().saturating_sub(STATUS_SECONDS);
        let slots = self.store.slots(since).await?;
        {
            let mut statuses = self.statuses.write().await;
            for slot in slots {
                statuses.insert(slot.id.clone(), slot.status_value());
            }
        }
        let saved = self.store.gas(self.gas_source(), 0).await?;
        *self.gas.lock().unwrap() = gas::History::from_saved(saved);
        Ok(())
    }

    /// Time a batch needs from now to settle: the longest aggregation, unless done, and a block
    /// for each of its remaining `steps` transactions.
    fn horizon(&self, aggregate: bool, steps: u64) -> u64 {
        let aggregation = if aggregate {
            self.host.config().batch.aggregate_timeout_seconds
        } else {
            0
        };
        aggregation + steps * BLOCK_SECONDS
    }

    async fn save(&self, slot: &Slot) -> Result<()> {
        self.store.update(slot).await?;
        self.statuses
            .write()
            .await
            .insert(slot.id.clone(), slot.status_value());
        Ok(())
    }

    async fn finish(&self, slot: &mut Slot, status: Status, reason: Option<&str>) -> Result<()> {
        slot.status = status;
        slot.reason = reason.map(str::to_owned);
        slot.finished_at = Some(self.host.now());
        // A commit sent for its root is paid for only by a slot of that root that settles.
        log(
            "batch slot finished",
            json!({"slot":slot.id,"state":status.name(),"reason":reason,
                "rootCommit":slot.root_commit.map(|(hash, _)| hash)}),
        );
        self.save(slot).await
    }

    async fn spent(&self, slot: &Slot) -> Result<bool> {
        for nullifier in slot.nullifiers {
            if self.host.spent(nullifier).await? {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Records `slots` as settled, each by its transaction: their fee notes and memos first, in
    /// the executor's journal and memo store, then their statuses. Run again, it records the same.
    async fn record(&self, slots: &mut [(Slot, B256)]) -> Result<()> {
        if slots.is_empty() {
            return Ok(());
        }
        let ids: Vec<String> = slots.iter().map(|(slot, _)| slot.id.clone()).collect();
        let payloads = self.store.payloads(&ids).await?;
        let mut fee_notes = Vec::new();
        let mut token_fees = Vec::new();
        let mut memos = Vec::new();
        let mut root_commits = Vec::new();
        for ((slot, _), (_, memo)) in slots.iter().zip(&payloads) {
            if let Some(note) = &slot.fee_note {
                fee_notes.push(note.clone());
            } else if let Some(credit) = crate::storage::journal::earnings::Credit::from_quote(
                self.host.config(),
                &slot.quote,
            ) {
                token_fees.push((alloy::primitives::keccak256(slot.id.as_bytes()), credit));
            }
            memos.push((slot.id.clone(), format!("0x{}", hex::encode(memo))));
            if let Some((hash, _)) = slot.root_commit
                && !root_commits.contains(&hash)
            {
                root_commits.push(hash);
            }
        }
        self.host
            .transaction(BatchCommand::Settled {
                fee_notes,
                token_fees,
                memos,
                root_commits,
            })
            .await?;
        for (slot, hash) in slots.iter_mut() {
            slot.transaction_hash = Some(*hash);
            self.finish(slot, Status::Settled, None).await?;
        }
        Ok(())
    }

    /// A slot whose notes are spent: settled if they were spent into its own outputs, by anyone
    /// (a certified batch of it settled by another sender), else skipped.
    async fn resolve_spent(&self, slot: Slot) -> Result<()> {
        match self.host.landed(&slot).await? {
            Some(hash) => self.record(&mut [(slot, hash)]).await,
            None => {
                let mut slot = slot;
                self.finish(&mut slot, Status::Skipped, Some("spent")).await
            }
        }
    }

    /// Slots released after their batch was certified, which anyone may still settle with that
    /// batch until their deadline: one that landed after all is recorded as settled.
    async fn watch(&self) -> Result<()> {
        let now = self.host.now();
        for mut slot in self.store.certified().await? {
            if let Some(hash) = self.host.landed(&slot).await? {
                log("batch slot landed after release", json!({"slot":slot.id}));
                self.record(&mut [(slot, hash)]).await?;
            } else if now > slot.expiry() + WATCH_SECONDS {
                slot.certified = false;
                self.save(&slot).await?;
            }
        }
        Ok(())
    }

    /// One block's work, then the report `/relay/batch` serves.
    pub async fn tick(&mut self) -> Result<()> {
        if let Err(error) = self.commit_roots().await {
            log(
                "batch root commits wait",
                json!({"error":error.to_string()}),
            );
        }
        let work = match self.store.open_batch().await? {
            Some(batch) => self.advance(batch).await,
            None if crate::runtime::priority::waiting() => Ok(()),
            None => self.queue().await,
        };
        if let Err(error) = self.publish().await {
            log("batch report waits", json!({"error":error.to_string()}));
        }
        work
    }

    /// Samples the gas price into the 30-day median (and fills one page of its past), then
    /// rebuilds the report from the store: the queue, the batch in flight, the last day.
    pub async fn publish(&self) -> Result<()> {
        let now = self.host.now();
        let config = self.host.config();
        let price = self.host.price().await?;
        let source = self.gas_source();
        if price.source == source {
            let finished = self.gas.lock().unwrap().sample(price.block, price.base_fee);
            if let Some((bucket, median)) = finished {
                self.store.save_gas(source, bucket, median).await?;
            }
            let page = self.gas.lock().unwrap().next_page();
            if let Some((newest, count)) = page {
                match self.host.fee_history(newest, count).await {
                    Ok((oldest, fees)) => {
                        let filled = self.gas.lock().unwrap().absorb(oldest, &fees);
                        for (bucket, median) in filled {
                            self.store.save_gas(source, bucket, median).await?;
                        }
                    }
                    Err(error) => {
                        if self.gas.lock().unwrap().page_failed() {
                            log(
                                "gas history unavailable",
                                json!({"source":source,"error":error.to_string()}),
                            );
                        }
                    }
                }
            }
        }
        let open = self.store.open_batch().await?;
        let in_batch: Vec<String> = open.as_ref().map(|b| b.slots.clone()).unwrap_or_default();
        let mut queued = queue::Queued::default();
        let mut oldest = None::<u64>;
        let mut next_deadline = None::<u64>;
        for slot in self.store.live().await? {
            if slot.status != Status::Queued || in_batch.contains(&slot.id) || now > slot.expiry() {
                continue;
            }
            let Ok(value) = self.host.value(&slot).await else {
                continue;
            };
            queued.count += 1;
            queued.value = queued.value.saturating_add(value);
            queued.payout_gas += slot.payout_gas;
            oldest = Some(oldest.map_or(slot.admitted_at, |at| at.min(slot.admitted_at)));
            next_deadline = Some(next_deadline.map_or(slot.expiry(), |at| at.min(slot.expiry())));
        }
        let day = now.saturating_sub(86_400);
        let recent = self.store.slots(day).await?;
        let admitted_24h = recent.iter().filter(|s| s.admitted_at >= day).count() as u64;
        let settled: Vec<&Slot> = recent
            .iter()
            .filter(|s| s.status == Status::Settled && s.finished_at.is_some_and(|at| at >= day))
            .collect();
        let mut waits: Vec<u64> = settled
            .iter()
            .filter_map(|s| s.finished_at.map(|at| at.saturating_sub(s.admitted_at)))
            .collect();
        waits.sort_unstable();
        let mut batches: Vec<&String> = settled.iter().filter_map(|s| s.batch.as_ref()).collect();
        batches.sort();
        batches.dedup();
        let aggregation = self.aggregation_estimate();
        let in_flight = open
            .as_ref()
            .filter(|b| b.stage != super::Stage::Done)
            .map(|b| {
                let blocks = 4u64.saturating_sub(b.step as u64) * BLOCK_SECONDS;
                let (stage, eta) = match b.stage {
                    super::Stage::Aggregating => {
                        let since = match self.aggregating_since.load(Ordering::Relaxed) {
                            0 => now,
                            at => at,
                        };
                        (
                            "aggregating",
                            aggregation.saturating_sub(now.saturating_sub(since)) + blocks,
                        )
                    }
                    _ => ("settling", blocks),
                };
                queue::InFlight {
                    stage,
                    slots: b.slots.len(),
                    started_at: b.started_at,
                    eta_seconds: eta,
                }
            });
        let measured = self.aggregation_seconds.load(Ordering::Relaxed);
        let report = queue::Report {
            block: price.block,
            now,
            queued,
            oldest_admitted: oldest,
            next_deadline,
            in_flight,
            start_price: price.start,
            base_fee: price.base_fee,
            median: self.gas.lock().unwrap().median(),
            gas_source: price.source,
            admitted_24h,
            settled_24h: settled.len() as u64,
            batches_24h: batches.len() as u64,
            median_wait: (!waits.is_empty()).then(|| waits[(waits.len() - 1) / 2]),
            last_settled_at: settled.iter().filter_map(|s| s.finished_at).max(),
            aggregation_seconds: (measured > 0).then_some(measured),
            settle_seconds: aggregation + 4 * BLOCK_SECONDS,
        };
        *self.report.write().await = report.value(config);
        Ok(())
    }

    /// While a batch aggregates: new slots' roots are committed, queued slots that expired or were
    /// spent are finished, and the report is rebuilt, each block.
    async fn upkeep(&self, in_batch: &[String]) -> Result<()> {
        if let Err(error) = self.commit_roots().await {
            log(
                "batch root commits wait",
                json!({"error":error.to_string()}),
            );
        }
        let now = self.host.now();
        for mut slot in self.store.live().await? {
            if slot.status != Status::Queued || in_batch.contains(&slot.id) {
                continue;
            }
            if now > slot.expiry() {
                self.finish(&mut slot, Status::Expired, None).await?;
            } else if self.spent(&slot).await? {
                self.resolve_spent(slot).await?;
            }
        }
        self.publish().await
    }

    /// Drops dead slots, and starts a batch once the live ones pay for it.
    async fn queue(&mut self) -> Result<()> {
        // A transaction of a batch finished before its receipt was forgotten.
        if let BatchSent::Mined { hash, .. } = self.host.transaction(BatchCommand::Poll).await? {
            self.host.transaction(BatchCommand::Finish(hash)).await?;
        }
        self.watch().await?;
        let now = self.host.now();
        let horizon = self.horizon(true, 4);
        let mut queued = Vec::new();
        for mut slot in self.store.live().await? {
            if slot.status != Status::Queued {
                // Its batch was never saved: it waits again.
                slot.status = Status::Queued;
                slot.batch = None;
                self.save(&slot).await?;
            }
            if now > slot.expiry() {
                self.finish(&mut slot, Status::Expired, None).await?;
            } else if self.spent(&slot).await? {
                self.resolve_spent(slot).await?;
            } else if slot.expiry() < now + horizon {
                self.finish(&mut slot, Status::Released, Some("deadline"))
                    .await?;
            } else if slot.refund_at <= now && !slot.commit {
                // A `newRoot` slot waits until its root is known (`commit_roots`).
                queued.push(slot);
            }
        }
        if queued.len() < pricing::MIN_SLOTS || !self.host.ready() {
            return Ok(());
        }
        let price = self.host.price().await?;
        let config = self.host.config();
        if price.price > crate::config::uint(&config.max_fee_per_gas_wei)? {
            return Ok(());
        }
        // A slot the engine would release within `URGENT_BLOCKS` for its deadline.
        let urgent_by = now + horizon + queue::URGENT_BLOCKS * BLOCK_SECONDS;
        let mut ranked = Vec::new();
        for slot in queued {
            // A fee that cannot be valued now is not counted on.
            let Ok(value) = self.host.value(&slot).await else {
                continue;
            };
            let urgent = slot.expiry() < urgent_by;
            ranked.push((slot, value, urgent));
        }
        // Urgent slots first, soonest deadline first; then what the fees are worth; then first
        // admitted.
        ranked.sort_by(|a, b| {
            b.2.cmp(&a.2)
                .then_with(|| {
                    if a.2 {
                        a.0.expiry().cmp(&b.0.expiry())
                    } else {
                        std::cmp::Ordering::Equal
                    }
                })
                .then_with(|| b.1.cmp(&a.1))
                .then_with(|| (a.0.admitted_at, &a.0.id).cmp(&(b.0.admitted_at, &b.0.id)))
        });
        let candidates: Vec<Candidate> = ranked
            .iter()
            .map(|(slot, value, _)| Candidate {
                value: *value,
                fee_note: slot.fee_note.is_some(),
                aave: slot.aave,
                payout_gas: slot.payout_gas,
            })
            .collect();
        let newest = ranked.iter().map(|r| r.0.admitted_at).max().unwrap_or(0);
        let margin = config.batch.margin_bps;
        let (chosen, reason, margin) =
            match pricing::choose(config, &candidates, price.start, price.claim, margin) {
                Some(chosen) => {
                    let urgent = chosen.iter().any(|&i| ranked[i].2);
                    let oldest = chosen
                        .iter()
                        .map(|&i| ranked[i].0.admitted_at)
                        .min()
                        .unwrap_or(now);
                    let Some(reason) = queue::trigger(
                        chosen.len(),
                        urgent,
                        newest,
                        oldest,
                        now,
                        config.batch.target_wait_seconds,
                    ) else {
                        return Ok(());
                    };
                    (chosen, reason, margin)
                }
                // Not covered with the full margin: a slot about to miss its deadline still
                // settles if the thinner urgent margin covers its batch.
                None if ranked.iter().any(|r| r.2) => {
                    let urgent_margin = config.batch.urgent_margin_bps;
                    match pricing::choose(
                        config,
                        &candidates,
                        price.start,
                        price.claim,
                        urgent_margin,
                    ) {
                        Some(chosen) if chosen.iter().any(|&i| ranked[i].2) => {
                            (chosen, "deadline", urgent_margin)
                        }
                        _ => return Ok(()),
                    }
                }
                None => return Ok(()),
            };
        let chosen: Vec<Slot> = chosen.into_iter().map(|i| ranked[i].0.clone()).collect();
        // A token payout the token refuses (a blacklisted payee, a paused token) would revert the
        // whole batch: such a slot leaves, and the next block chooses again.
        let mut refused = false;
        let mut kept = Vec::new();
        for mut slot in chosen {
            if self.host.pays(&slot).await? {
                kept.push(slot);
            } else {
                self.finish(&mut slot, Status::Released, Some("payout_failed"))
                    .await?;
                refused = true;
            }
        }
        if refused {
            return Ok(());
        }
        let mut chosen = kept;
        let id = batch_id(&chosen);
        let batch = Batch {
            id: id.clone(),
            slots: chosen.iter().map(|slot| slot.id.clone()).collect(),
            stage: Stage::Aggregating,
            step: 0,
            gas_used: 0,
            spent_wei: U256::ZERO,
            settlement: None,
            transactions: Vec::new(),
            calls: Vec::new(),
            uncovered_since: None,
            margin_bps: Some(margin),
            started_at: now,
        };
        self.store.save_batch(&batch).await?;
        for slot in &mut chosen {
            slot.status = Status::Aggregating;
            slot.batch = Some(id.clone());
            self.save(slot).await?;
        }
        log(
            "batch started",
            json!({"batch":id,"slots":chosen.len(),"reason":reason,"marginBps":margin,"priceWei":price.price.to_string(),
                "startPriceWei":price.start.to_string(),
                "oldestQueueSeconds":chosen.iter().map(|slot| now.saturating_sub(slot.admitted_at)).max(),
                "shortestDeadlineSeconds":chosen.iter().map(|slot| slot.expiry().saturating_sub(now)).min()}),
        );
        // The batch runs to its end within this tick: say it is in flight before it aggregates,
        // so `/relay/batch` shows it (its slots, its ETA) while it does.
        if let Err(error) = self.publish().await {
            log("batch report waits", json!({"error":error.to_string()}));
        }
        self.advance(batch).await
    }

    async fn batch_slots(&self, batch: &Batch) -> Result<Vec<Slot>> {
        let mut slots = Vec::with_capacity(batch.slots.len());
        for id in &batch.slots {
            slots.push(self.store.get(id).await?.context("Batch slot missing")?);
        }
        Ok(slots)
    }

    async fn release(
        &self,
        mut batch: Batch,
        slots: &mut [Slot],
        status: Status,
        reason: &str,
    ) -> Result<()> {
        // Once its digest is certified, anyone can still settle the batch: its slots are watched.
        let certified = batch.step >= 3;
        for slot in slots.iter_mut().filter(|slot| slot.status.live()) {
            slot.certified = certified;
            self.finish(slot, status, Some(reason)).await?;
        }
        batch.stage = Stage::Done;
        self.store.save_batch(&batch).await?;
        log(
            "batch aborted",
            json!({"batch":batch.id,"reason":reason,"step":batch.step,"spentWei":batch.spent_wei.to_string()}),
        );
        Ok(())
    }

    async fn requeue(&self, mut batch: Batch, slots: &mut [Slot]) -> Result<()> {
        for slot in slots.iter_mut().filter(|slot| slot.status.live()) {
            slot.status = Status::Queued;
            slot.batch = None;
            self.save(slot).await?;
        }
        batch.stage = Stage::Done;
        self.store.save_batch(&batch).await?;
        log(
            "batch returned to the queue",
            json!({"batch":batch.id,"spentWei":batch.spent_wei.to_string()}),
        );
        Ok(())
    }

    async fn advance(&mut self, mut batch: Batch) -> Result<()> {
        let mut slots = match self.batch_slots(&batch).await {
            Ok(slots) => slots,
            Err(_) => {
                batch.stage = Stage::Done;
                return self.store.save_batch(&batch).await;
            }
        };
        if let Some(settled) = batch.settlement.clone() {
            return self.settled(batch, &mut slots, settled).await;
        }
        if slots.iter().any(|slot| slot.status == Status::Released) {
            // An abort stopped midway: what is still live waits for another batch.
            return self.requeue(batch, &mut slots).await;
        }
        loop {
            match batch.stage {
                Stage::Aggregating => {
                    let now = self.host.now();
                    let soonest = slots.iter().map(Slot::expiry).min().unwrap_or(0);
                    if batch.calls.is_empty() && soonest < now + self.horizon(true, 4) {
                        return self
                            .release(batch, &mut slots, Status::Released, "deadline")
                            .await;
                    }
                    if batch.calls.is_empty() {
                        if crate::runtime::priority::waiting() {
                            return Ok(());
                        }
                        let _lease = crate::runtime::priority::enter()?;
                        let started = self.host.now();
                        self.aggregating_since.store(started, Ordering::Relaxed);
                        let result = self.aggregate_keeping_up(&batch.slots, &slots).await;
                        self.aggregating_since.store(0, Ordering::Relaxed);
                        match result {
                            Ok(calls) => {
                                let seconds = self.host.now().saturating_sub(started).max(1);
                                self.aggregation_seconds.store(seconds, Ordering::Relaxed);
                                self.low_memory.store(false, Ordering::Relaxed);
                                log(
                                    "batch aggregated",
                                    json!({"batch":batch.id,"slots":slots.len(),"seconds":seconds}),
                                );
                                batch.calls = calls;
                            }
                            Err(error) => {
                                let killed = error.is::<super::prover::Killed>();
                                log(
                                    "batch aggregation failed",
                                    json!({"reason":super::prover::failure_reason(&error)}),
                                );
                                if killed {
                                    // Retry SIGKILL as possible memory pressure. The slots
                                    // wait again without a failure and the next try keeps
                                    // every large layer lazy.
                                    self.low_memory.store(true, Ordering::Relaxed);
                                    return self.requeue(batch, &mut slots).await;
                                }
                                return self.failed(batch, slots).await;
                            }
                        }
                    }
                    batch.stage = Stage::Settling;
                    self.store.save_batch(&batch).await?;
                    for slot in &mut slots {
                        slot.status = Status::Settling;
                        self.save(slot).await?;
                    }
                }
                Stage::Settling => return self.settle(batch, slots).await,
                Stage::Done => return Ok(()),
            }
        }
    }

    /// Commits the pool's current root for the queued `newRoot` slots proved against it, once per
    /// root, as soon as they are admitted: a later note would leave their root uncommittable. A
    /// root the pool knows (by this commit or anyone's) frees its slots to join a batch; one a note
    /// overtook before it was committed releases them (`root_changed`). The commit is the
    /// executor's (`Host::commit_root`), within its gas price cap and per-transaction and daily
    /// budgets; while those or another unmined transaction of the executor stop it, the next
    /// block tries again. Once root commits no fee has paid for have used up
    /// `rootCommitBudgetWei` for the day, the slots are released (`root_commit_budget`).
    pub async fn commit_roots(&self) -> Result<()> {
        let mut roots = std::collections::BTreeMap::<B256, Vec<Slot>>::new();
        for slot in self.store.live().await? {
            if slot.commit && slot.status == Status::Queued {
                roots.entry(slot.root).or_default().push(slot);
            }
        }
        let mut current = None;
        for (root, mut slots) in roots {
            let sent = slots
                .iter()
                .filter_map(|slot| slot.root_commit)
                .max_by_key(|&(_, at)| at);
            if self.host.known_root(root).await? {
                for slot in &mut slots {
                    slot.commit = false;
                    self.save(slot).await?;
                }
                // What the relayer's own commit cost, when it was the one that landed (anyone may
                // commit the root): the slots' root fees pay it back once one of them settles.
                let mined = match sent {
                    Some((hash, _)) => self.host.receipt(hash).await.ok().flatten(),
                    None => None,
                };
                log(
                    "batch root committed",
                    json!({"root":root,"slots":slots.len(),"transactionHash":sent.map(|(hash, _)| hash),
                        "gasUsed":mined.map(|(_, gas, _)| gas),"costWei":mined.map(|(_, _, wei)| wei.to_string())}),
                );
                continue;
            }
            let current = match current {
                Some(current) => current,
                None => *current.insert(self.host.current_root().await?),
            };
            if current != root {
                // A note landed before the root was committed: it can never be now.
                log(
                    "batch root overtaken",
                    json!({"root":root,"slots":slots.len(),"transactionHash":sent.map(|(hash, _)| hash)}),
                );
                for slot in &mut slots {
                    self.finish(slot, Status::Released, Some("root_changed"))
                        .await?;
                }
                continue;
            }
            let now = self.host.now();
            if sent.is_some_and(|(_, at)| now < at + COMMIT_RESEND_SECONDS) || !self.host.ready() {
                continue;
            }
            match self.host.commit_root().await {
                Ok(hash) => {
                    *self.commit_waits.lock().unwrap() = None;
                    for slot in &mut slots {
                        slot.root_commit = Some((hash, now));
                        self.save(slot).await?;
                    }
                    log(
                        "batch root commit sent",
                        json!({"root":root,"slots":slots.len(),"transactionHash":hash,"resent":sent.is_some()}),
                    );
                }
                // Root commits no fee has paid for used up `rootCommitBudgetWei` today: nothing
                // commits this root before a later note strands it, so its slots go now.
                Err(error)
                    if error
                        .downcast_ref::<nonce::Delay>()
                        .is_some_and(|delay| delay.0 == "root_commit_budget") =>
                {
                    log(
                        "batch root commit refused",
                        json!({"root":root,"slots":slots.len(),"reason":"root_commit_budget"}),
                    );
                    for slot in &mut slots {
                        self.finish(slot, Status::Released, Some("root_commit_budget"))
                            .await?;
                    }
                }
                Err(error) => {
                    let error = error.to_string();
                    let mut waits = self.commit_waits.lock().unwrap();
                    if waits.as_deref() != Some(error.as_str()) {
                        log(
                            "batch root commit waits",
                            json!({"root":root,"slots":slots.len(),"error":error}),
                        );
                        *waits = Some(error);
                    }
                }
            }
        }
        Ok(())
    }

    /// An aggregation failed: a slot whose proof `batch-check` now refuses is released, and the
    /// others return to the queue, each released once it has sat through `MAX_FAILURES`.
    async fn failed(&self, batch: Batch, mut slots: Vec<Slot>) -> Result<()> {
        let ids: Vec<String> = slots.iter().map(|slot| slot.id.clone()).collect();
        let payloads = self.store.payloads(&ids).await?;
        let mut rest = Vec::new();
        for (slot, (proof, _)) in slots.iter_mut().zip(&payloads) {
            if !self.host.check(slot, proof).await.unwrap_or(true) {
                self.finish(slot, Status::Released, Some("invalid_proof"))
                    .await?;
                continue;
            }
            slot.failures += 1;
            if slot.failures >= MAX_FAILURES {
                self.finish(slot, Status::Released, Some("aggregation_failed"))
                    .await?;
            } else {
                rest.push(slot.clone());
            }
        }
        self.requeue(batch, &mut rest).await
    }

    /// `aggregate`, keeping the queue and the report up to date each block while it runs: the
    /// prover is a subprocess, so the engine only waits on it.
    async fn aggregate_keeping_up(
        &self,
        in_batch: &[String],
        slots: &[Slot],
    ) -> Result<Vec<alloy::primitives::Bytes>> {
        let aggregation = self.aggregate(slots);
        tokio::pin!(aggregation);
        loop {
            tokio::select! {
                result = &mut aggregation => return result,
                _ = tokio::time::sleep(std::time::Duration::from_secs(BLOCK_SECONDS)) => {
                    if let Err(error) = self.upkeep(in_batch).await {
                        log("batch upkeep waits", json!({"error":error.to_string()}));
                    }
                }
            }
        }
    }

    async fn aggregate(&self, slots: &[Slot]) -> Result<Vec<alloy::primitives::Bytes>> {
        let ids: Vec<String> = slots.iter().map(|slot| slot.id.clone()).collect();
        let proofs: Vec<Vec<u8>> = self
            .store
            .payloads(&ids)
            .await?
            .into_iter()
            .map(|(proof, _)| proof)
            .collect();
        let out = tempfile::tempdir()?;
        self.host
            .aggregate(&proofs, out.path(), self.low_memory.load(Ordering::Relaxed))
            .await?;
        let sides: Vec<settlement::Side> = slots.iter().map(|slot| slot.side.clone()).collect();
        settlement::calls(out.path(), self.host.config().pool, &sides)
    }

    /// The slots of a batch that should still settle once its remaining `steps` are mined: not
    /// spent, not past their deadline by then. Their fees' worth and fee notes.
    async fn coverage(&self, slots: &[Slot], steps: u64) -> Result<(U256, u64)> {
        let by = self.host.now() + self.horizon(false, steps);
        let mut value = U256::ZERO;
        let mut notes = 0;
        for slot in slots {
            if !slot.status.live() || slot.expiry() < by || self.spent(slot).await? {
                continue;
            }
            let Ok(worth) = self.host.value(slot).await else {
                continue;
            };
            value = value.saturating_add(worth);
            notes += u64::from(slot.fee_note.is_some());
        }
        Ok((value, notes))
    }

    /// Gas the batch still needs: the route for its slots less what its mined transactions used.
    fn remaining(&self, batch: &Batch, slots: &[Slot]) -> u64 {
        let payouts = slots.iter().map(|slot| slot.payout_gas).sum();
        pricing::route_gas(self.host.config(), slots.len() as u64, payouts)
            .saturating_sub(batch.gas_used)
    }

    /// The fee caps step `batch.step` may be signed at, for a transaction of `gas` (its
    /// simulation) and `limit`.
    ///
    /// At `safe`, everything the batch has spent (`batch.spent_wei`) and may still spend stays
    /// within its live slots' fees: the first transaction needs the whole route covered with the
    /// margin at the start price, each later one what is left of the fees once what was spent is
    /// taken off. `last` covers only what is still to be spent, since what was mined is spent
    /// whatever happens: used only once the slots' deadlines leave no later block, it makes the
    /// smallest loss of a batch its fees can no longer pay for in full (a rise in gas faster than
    /// the start price allows for, or notes their owners spent after it started).
    async fn caps(
        &self,
        batch: &Batch,
        slots: &[Slot],
        gas: u64,
        limit: u64,
        price: &Price,
    ) -> Result<Caps> {
        let steps = (4 - batch.step) as u64;
        let (value, notes) = self.coverage(slots, steps).await?;
        let remaining = if batch.step == 3 {
            gas
        } else {
            self.remaining(batch, slots).max(gas)
        };
        // The margin it started with: an urgent batch's thinner one (`queue`).
        let margin = batch
            .margin_bps
            .unwrap_or(self.host.config().batch.margin_bps);
        let claim = price.claim;
        Ok(if batch.step == 0 {
            // Whatever the batch has spent already counts with the margin.
            let cost =
                pricing::cost(remaining, price.start, notes, claim).saturating_add(batch.spent_wei);
            let spent =
                batch.spent_wei.saturating_mul(U256::from(10_000 + margin)) / U256::from(10_000);
            Caps {
                value,
                safe: if pricing::covers(value, cost, margin) {
                    pricing::covered_price(
                        value.saturating_sub(spent),
                        remaining,
                        limit,
                        notes,
                        claim,
                        margin,
                    )
                } else {
                    U256::ZERO
                },
                last: U256::ZERO,
                cost,
            }
        } else {
            let left = value.saturating_sub(batch.spent_wei);
            Caps {
                value,
                safe: pricing::covered_price(left, remaining, limit, notes, claim, 0),
                last: pricing::covered_price(value, remaining, limit, notes, claim, 0),
                cost: pricing::cost(remaining, price.price, notes, claim)
                    .saturating_add(batch.spent_wei),
            }
        })
    }

    /// Whether the batch's slots leave no block after this one for its remaining `steps`.
    fn last_block(&self, slots: &[Slot], steps: u64) -> bool {
        let latest = slots
            .iter()
            .filter(|slot| slot.status.live())
            .map(Slot::expiry)
            .max()
            .unwrap_or(0);
        latest < self.host.now() + self.horizon(false, steps + 1)
    }

    async fn settle(&mut self, mut batch: Batch, mut slots: Vec<Slot>) -> Result<()> {
        let config = self.host.config();
        let target = config
            .batch_settlement
            .context("Batch settlement not configured")?;
        loop {
            match self.host.transaction(BatchCommand::Poll).await? {
                BatchSent::Pending {
                    signed_at,
                    gas,
                    max_fee,
                    priority,
                    confirming,
                    ..
                } => {
                    let now = self.host.now();
                    // One in a block only waits for its confirmations, and a cancel already pending
                    // is left to be mined as it is.
                    if confirming || now < signed_at + BUMP_SECONDS || gas == BATCH_CANCEL_GAS {
                        return Ok(());
                    }
                    // Raised only while the fees still cover the higher cap.
                    let price = self.host.price().await?;
                    let next_fee = nonce::bumped(u128::try_from(max_fee)?)?.max(price.max_fee);
                    let next_priority =
                        nonce::bumped(u128::try_from(priority)?)?.max(price.priority);
                    let steps = (4 - batch.step) as u64;
                    let caps = self.caps(&batch, &slots, gas, gas, &price).await?;
                    let last = self.last_block(&slots, steps);
                    let cap = if last {
                        caps.safe.max(caps.last)
                    } else {
                        caps.safe
                    };
                    let policy = crate::config::uint(&config.max_fee_per_gas_wei)?;
                    if next_fee <= cap && next_fee <= policy {
                        let _ = self
                            .host
                            .transaction(BatchCommand::Bump {
                                max_fee: next_fee,
                                priority: next_priority.min(next_fee),
                            })
                            .await;
                        return Ok(());
                    }
                    // It cannot be raised within its fees. Once it can no longer help (its slots'
                    // deadlines leave it no room, or nothing of the batch is spent yet and it has
                    // waited long), its nonce is freed for the executor's other transactions: the
                    // cancel's 21,000 gas is the one cost no slot pays for.
                    let latest = slots.iter().map(Slot::expiry).max().unwrap_or(0);
                    let hopeless = latest < now + self.horizon(false, steps);
                    let stale = batch.step == 0 && now >= signed_at + CANCEL_SECONDS;
                    if (hopeless || stale) && next_fee <= policy {
                        log(
                            "batch transaction cancels",
                            json!({"batch":batch.id,"step":batch.step}),
                        );
                        let _ = self
                            .host
                            .transaction(BatchCommand::Cancel {
                                max_fee: next_fee,
                                priority: next_priority.min(next_fee),
                            })
                            .await;
                    }
                    return Ok(());
                }
                BatchSent::Mined {
                    hash,
                    success,
                    gas_used,
                    logs,
                    input,
                    fee_wei,
                } => {
                    if batch.transactions.contains(&hash) {
                        self.host.transaction(BatchCommand::Finish(hash)).await?;
                        continue;
                    }
                    let step = batch
                        .calls
                        .get(batch.step)
                        .map(keccak256)
                        .context("Missing batch call")?;
                    batch.gas_used = batch.gas_used.saturating_add(gas_used);
                    batch.spent_wei = batch.spent_wei.saturating_add(fee_wei);
                    if input != step {
                        self.store.save_batch(&batch).await?;
                        self.host.transaction(BatchCommand::Finish(hash)).await?;
                        if gas_used == 0 {
                            // Another transaction took its nonce: it never ran, and is sent again.
                            continue;
                        }
                        // Its cancel was mined in its place.
                        if batch.step == 0 {
                            return self.requeue(batch, &mut slots).await;
                        }
                        return self
                            .release(batch, &mut slots, Status::Released, "not_covered")
                            .await;
                    }
                    if success {
                        batch.transactions.push(hash);
                        batch.step += 1;
                        batch.uncovered_since = None;
                        if batch.step == 4 {
                            // Saved before any slot is finished: a restart finishes them alike.
                            let settled = Settlement { hash, logs };
                            batch.settlement = Some(settled.clone());
                            self.store.save_batch(&batch).await?;
                            self.host.transaction(BatchCommand::Finish(hash)).await?;
                            return self.settled(batch, &mut slots, settled).await;
                        }
                        self.store.save_batch(&batch).await?;
                        self.host.transaction(BatchCommand::Finish(hash)).await?;
                        continue;
                    }
                    self.store.save_batch(&batch).await?;
                    self.host.transaction(BatchCommand::Finish(hash)).await?;
                    return self
                        .release(batch, &mut slots, Status::Released, "settlement_failed")
                        .await;
                }
                BatchSent::Idle => return self.send(batch, slots, target).await,
            }
        }
    }

    /// Leaves out the slots whose token payout now fails before anything more is sent, as one
    /// would revert `settle` for all: they are released and the others aggregated again without
    /// them. Whether any was.
    async fn payouts(&self, batch: &Batch, slots: &mut [Slot]) -> Result<bool> {
        let mut failing = Vec::new();
        for (index, slot) in slots.iter().enumerate() {
            if slot.status.live() && !self.host.pays(slot).await? {
                failing.push(index);
            }
        }
        if failing.is_empty() {
            return Ok(false);
        }
        for &index in &failing {
            self.finish(&mut slots[index], Status::Released, Some("payout_failed"))
                .await?;
        }
        self.requeue(batch.clone(), slots).await?;
        Ok(true)
    }

    /// Slots of the batch that already settled, by anyone (its certified digest redeemed by
    /// another sender): recorded as settled, with their fee notes and memos. Whether none is left
    /// to settle.
    async fn landed(&self, batch: &mut Batch, slots: &mut [Slot]) -> Result<bool> {
        let mut landed = Vec::new();
        for slot in slots.iter() {
            if slot.status.live()
                && self.spent(slot).await?
                && let Some(hash) = self.host.landed(slot).await?
            {
                landed.push((slot.clone(), hash));
            }
        }
        self.record(&mut landed).await?;
        for (slot, _) in landed {
            if let Some(mine) = slots.iter_mut().find(|s| s.id == slot.id) {
                *mine = slot;
            }
        }
        if slots.iter().any(|slot| slot.status.live()) {
            return Ok(false);
        }
        batch.stage = Stage::Done;
        self.store.save_batch(batch).await?;
        log(
            "batch settled by another sender",
            json!({"batch":batch.id,"step":batch.step,"spentWei":batch.spent_wei.to_string()}),
        );
        Ok(true)
    }

    /// Sends the batch's next transaction if its fees cover it, else waits, or aborts once the
    /// slots' deadlines leave no room.
    async fn send(
        &mut self,
        mut batch: Batch,
        mut slots: Vec<Slot>,
        target: alloy::primitives::Address,
    ) -> Result<()> {
        let config = self.host.config();
        let step = batch.step;
        let steps = (4 - step) as u64;
        let data = batch
            .calls
            .get(step)
            .cloned()
            .context("Missing batch call")?;
        if self.landed(&mut batch, &mut slots).await? {
            return Ok(());
        }
        // A payout a token now refuses would revert `settle`: before more is spent on the batch,
        // its slot leaves.
        if step < 3 && self.payouts(&batch, &mut slots).await? {
            return Ok(());
        }
        let gas = match self.host.simulate(target, &data).await? {
            Simulated::Gas(gas) => gas,
            Simulated::Reverts(reason) => {
                log(
                    "batch transaction reverts",
                    json!({"batch":batch.id,"step":step,"reason":reason}),
                );
                // The certified digest fixes every row, so a `settle` that reverts is never sent
                // again: the slots whose payout now fails leave, and the others wait for a new
                // aggregation without them.
                if step == 3 && self.payouts(&batch, &mut slots).await? {
                    return Ok(());
                }
                return self
                    .release(batch, &mut slots, Status::Released, "settlement_failed")
                    .await;
            }
        };
        let limit = host::gas_limit(config, target, &data, gas)?;
        let price: Price = self.host.price().await?;
        let caps = self.caps(&batch, &slots, gas, limit, &price).await?;
        let last = self.last_block(&slots, steps);
        let cap = if caps.safe >= price.price {
            caps.safe
        } else if last {
            caps.last
        } else {
            U256::ZERO
        };
        let max_fee = price.max_fee.min(cap);
        if max_fee < price.price || max_fee.is_zero() {
            let now = self.host.now();
            let since = *batch.uncovered_since.get_or_insert(now);
            log(
                "batch waits for cover",
                json!({"batch":batch.id,"step":step,"valueWei":caps.value.to_string(),
                    "costWei":caps.cost.to_string(),"spentWei":batch.spent_wei.to_string(),"since":since}),
            );
            // No slot could still settle after waiting another block.
            if caps.value.is_zero() || last {
                if step == 0 {
                    // Nothing was sent: the slots wait for another batch, or their deadlines.
                    return self.requeue(batch, &mut slots).await;
                }
                return self
                    .release(batch, &mut slots, Status::Released, "not_covered")
                    .await;
            }
            return self.store.save_batch(&batch).await;
        }
        if caps.safe < price.price {
            log(
                "batch finishes below its cost",
                json!({"batch":batch.id,"step":step,"valueWei":caps.value.to_string(),
                    "spentWei":batch.spent_wei.to_string()}),
            );
        }
        batch.uncovered_since = None;
        self.store.save_batch(&batch).await?;
        match self
            .host
            .transaction(BatchCommand::Send(call(
                target,
                data,
                limit,
                max_fee,
                price.priority,
            )))
            .await
        {
            Ok(_) => Ok(()),
            // The executor is busy or a budget stops it: the next block tries again.
            Err(error) if error.is::<nonce::Delay>() => Ok(()),
            Err(error) => Err(error),
        }
    }

    /// Records what `settle` left, from the chain: a slot whose notes were spent into its own
    /// outputs settled (by this `settle`, or by anyone's before it), and its fee note and memo
    /// are kept; any other was skipped, for the reason the pool gave, else as spent.
    async fn settled(
        &self,
        mut batch: Batch,
        slots: &mut [Slot],
        settled: Settlement,
    ) -> Result<()> {
        let pool = self.host.config().pool;
        let skipped = settlement::skipped(&settled.logs, pool);
        let mut landed = Vec::new();
        for (index, slot) in slots.iter_mut().enumerate() {
            let by = if settled
                .logs
                .iter()
                .any(|log| host::settles(log, pool, slot))
            {
                Some(settled.hash)
            } else if slot.status == Status::Settled {
                slot.transaction_hash
            } else {
                self.host.landed(slot).await?
            };
            match by {
                Some(hash) => landed.push((slot.clone(), hash)),
                None => {
                    let reason = skipped
                        .iter()
                        .find(|(i, _)| *i == index)
                        .map_or("spent", |(_, reason)| reason.as_str());
                    slot.transaction_hash = Some(settled.hash);
                    self.finish(slot, Status::Skipped, Some(reason)).await?;
                }
            }
        }
        let count = landed.len();
        self.record(&mut landed).await?;
        for (slot, _) in &landed {
            if let Some(mine) = slots.iter_mut().find(|s| s.id == slot.id) {
                *mine = slot.clone();
            }
        }
        batch.stage = Stage::Done;
        self.store.save_batch(&batch).await?;
        log(
            "batch settled",
            json!({"batch":batch.id,"slots":slots.len(),"settled":count,"skipped":slots.len() - count,
                "transactionHash":settled.hash,"gasUsed":batch.gas_used,"spentWei":batch.spent_wei.to_string()}),
        );
        Ok(())
    }
}

fn batch_id(slots: &[Slot]) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    for slot in slots {
        hasher.update(slot.id.as_bytes());
    }
    hasher.update(rand_suffix());
    hex::encode(hasher.finalize())
}

fn rand_suffix() -> [u8; 32] {
    crate::crypto::random_key()
}

const _: () = assert!(BATCH_SLOTS == 16);
