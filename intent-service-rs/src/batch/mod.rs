//! The batch route: a queue of aggregatable client proofs that the relayer settles only once
//! their fees pay for the batch (docs/operations/RELAYER.md#batch-settlement).
//!
//! A wallet asks `/relay/quote` with `route: "batch"` for a transfer or a withdrawal, proves a
//! batch client proof that binds `BATCH_TAG` and the quote's fee and deadline, and sends it to
//! `/relay/submit` like a direct submission. Admission (`admission`) checks it with
//! `seal-stark batch-check`, locks its nullifiers and saves it in PostgreSQL as `queued`. A slot
//! proved against the pool's current, uncommitted root (`newRoot`) has that root committed by the
//! engine at once, before any later note can change it. At each block the engine (`engine`)
//! drops slots that can no longer settle and, once the live slots'
//! fees cover the four-transaction route with the margin (`pricing`), aggregates them with
//! `seal-stark aggregate` and settles them through the executor (`settlement`), checking the fees
//! still cover what is left before each transaction. `/relay/status/{id}` follows each slot:
//! `queued`, `aggregating`, `settling`, then `settled`, `skipped` (with its reason), `released`
//! or `expired`. `GET /relay/batch` reports the queue as a whole (`queue`): how full it is, the
//! batch in flight, the gas price against its 30-day median (`gas`), and each tier's outlook.

pub mod admission;
pub mod engine;
pub mod gas;
pub mod host;
pub mod pricing;
pub mod prover;
pub mod queue;
pub mod settlement;
pub mod store;
#[cfg(test)]
mod tests;

use crate::domain::relay::Quote;
use alloy::primitives::{B256, U256};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::BTreeMap, sync::Arc};
use tokio::sync::RwLock;

/// Where a slot is.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    /// Admitted; waiting for a batch its fees and the others' pay for.
    Queued,
    /// In a batch being aggregated.
    Aggregating,
    /// In a batch whose transactions are being sent.
    Settling,
    /// Settled on chain (`transactionHash`).
    Settled,
    /// The pool skipped it (`reason`): a nullifier was spent first, its deadline passed, its root
    /// was unknown or its refund early, or Aave could not pay. It was never charged.
    Skipped,
    /// It can no longer settle in time, or its batch could not be aggregated or paid for
    /// (`reason`). Prove again on the direct route. A slot released after its batch was certified
    /// (`certified`) can still be settled by anyone with that batch until its notes are spent or
    /// its deadline passes; the engine watches for that and then reports it `settled`.
    Released,
    /// Its deadline passed while it waited.
    Expired,
}
impl Status {
    pub fn name(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Aggregating => "aggregating",
            Self::Settling => "settling",
            Self::Settled => "settled",
            Self::Skipped => "skipped",
            Self::Released => "released",
            Self::Expired => "expired",
        }
    }
    /// Whether the slot still holds its nullifiers.
    pub fn live(self) -> bool {
        matches!(self, Self::Queued | Self::Aggregating | Self::Settling)
    }
}

/// An admitted slot, without its proof and memo (`store`).
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Slot {
    /// `journal::id` of the quote ID: the key `/relay/status/{quote id}` reads.
    pub id: String,
    /// SHA-256 of the submission as sent: a retry must send the same.
    pub digest: String,
    pub quote: Quote,
    pub status: Status,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub nullifiers: [B256; 2],
    pub root: B256,
    /// When a refund of a pending note may settle (`REFUND_DELAY` after its root); 0 when it
    /// refunds nothing.
    #[serde(default)]
    pub refund_at: u64,
    /// It pays out of an Aave position.
    pub aave: bool,
    /// The shares redeemed for an ETH withdrawal. Older slots lack this amount, so an
    /// ETH payout to code cannot be checked for them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub eth_payout_shares: Option<U256>,
    /// Its root was the pool's current root, uncommitted, under a `newRoot` quote, and the pool
    /// does not know it yet: the engine commits it at once (`Engine::commit_roots`) and the slot
    /// joins no batch until it is known.
    pub commit: bool,
    /// The `commitRoot` transaction the relayer sent for its root, and when: one per root, shared
    /// by every slot proved against it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_commit: Option<(B256, u64)>,
    /// Its three output commitments (payment, change, fee note): how its settlement is
    /// recognised on chain, whoever sent it.
    #[serde(default)]
    pub commitments: [B256; 3],
    /// The block admission read: none of its notes was spent before it.
    #[serde(default)]
    pub admitted_block: u64,
    /// What its payout adds to `settle` (`pricing::payout_gas`).
    #[serde(default)]
    pub payout_gas: u64,
    /// Aggregations of a batch holding it that failed while its proof still checked out.
    #[serde(default)]
    pub failures: u32,
    /// It was released after its batch's digest was certified on chain.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub certified: bool,
    /// Output 2, the relayer's fee note, and its ledger row (`FeeKey::ledger_row`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fee_note: Option<(String, String)>,
    pub side: settlement::Side,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub batch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transaction_hash: Option<B256>,
    pub admitted_at: u64,
    /// When it settled, was skipped, released or expired.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<u64>,
}
impl Slot {
    pub fn expiry(&self) -> u64 {
        self.side.expiry
    }
    /// What `/relay/status` answers for it.
    pub fn status_value(&self) -> Value {
        let mut value =
            json!({"state": self.status.name(), "route": "batch", "deadline": self.expiry()});
        if let Some(reason) = &self.reason {
            value["reason"] = json!(reason);
        }
        if let Some(hash) = &self.transaction_hash {
            value["transactionHash"] = json!(hash);
        }
        value
    }
}

/// A batch the engine aggregates and settles: its slots in slot order, and how far it got.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Batch {
    pub id: String,
    pub slots: Vec<String>,
    pub stage: Stage,
    /// The next of the four transactions.
    pub step: usize,
    /// Gas the mined transactions used.
    pub gas_used: u64,
    /// What the mined transactions cost the executor, in wei.
    #[serde(default)]
    pub spent_wei: alloy::primitives::U256,
    /// `settle`'s receipt, saved before any slot is finished, so a restart finishes them alike.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settlement: Option<Settlement>,
    /// The mined transactions, in order.
    pub transactions: Vec<B256>,
    /// The calldata of the four transactions, once aggregated (`settlement::calls`).
    #[serde(default)]
    pub calls: Vec<alloy::primitives::Bytes>,
    /// When its fees first stopped covering what is left, if they do not now.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uncovered_since: Option<u64>,
    /// The margin its fees had to cover it with to start: `batch.marginBps`, or
    /// `batch.urgentMarginBps` for one started to save a slot from its deadline.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub margin_bps: Option<u64>,
    pub started_at: u64,
}
/// A mined `settle`: its hash and its receipt's logs.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Settlement {
    pub hash: B256,
    pub logs: Vec<Value>,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Stage {
    Aggregating,
    Settling,
    Done,
}

/// The statuses of recent slots, as the engine last saved them: `/relay/status` reads these
/// without touching the database.
pub type Statuses = Arc<RwLock<BTreeMap<String, Value>>>;

/// The batch route as the API holds it: what `/relay/info` advertises, and the slots' statuses.
pub struct Route {
    pub statuses: Statuses,
    pub admission: admission::Admission,
    /// What `GET /relay/batch` answers (`queue`), rebuilt by the engine each block.
    pub report: engine::Report,
    /// The address batch transactions are sent from (`runtime::direct::batch::batch_signer`).
    pub signer: Option<alloy::primitives::Address>,
}
impl Route {
    /// `/relay/info`'s `batch`.
    pub fn info(&self, config: &crate::config::Config) -> Value {
        info(config, self.signer)
    }
    pub async fn status(&self, capability: &str) -> Option<Value> {
        let id = crate::storage::journal::id(capability).ok()?;
        self.statuses.read().await.get(&id).cloned()
    }
}

/// `/relay/info`'s `batch` for a relayer whose batch transactions come from `signer`.
pub fn info(config: &crate::config::Config, signer: Option<alloy::primitives::Address>) -> Value {
    json!({
            "signer": signer,
            "slots": crate::config::BATCH_SLOTS,
            "quoteSeconds": config.batch.quote_seconds,
            // In basis points: 1000 is 10%.
            "margin": config.batch.margin_bps,
            "marginBps": config.batch.margin_bps,
            "operations": crate::domain::relay::BATCH_OPERATIONS,
            "tiers": crate::domain::relay::BATCH_TIERS,
            "defaultTier": crate::domain::relay::DEFAULT_BATCH_TIER,
            "windows": windows(config),
    })
}

/// Offer only windows that leave time for both the client proof and admission. An empty
/// list disables new quotes. Keep the engine running to resolve previously accepted slots.
pub fn windows(config: &crate::config::Config) -> Vec<u64> {
    let allowed = config.batch.minimum_window_seconds()..=config.batch.quote_seconds;
    crate::domain::relay::BATCH_WINDOWS
        .into_iter()
        .filter(|seconds| allowed.contains(seconds))
        .collect()
}

/// Why the batch route is off, or `None` when it can run: a `batchSettlement` that the pool names
/// as its root verifier, `seal-stark` and the release root key on disk, and signing on.
pub async fn unavailable(
    config: &crate::config::Config,
    rpc: &crate::transport::rpc::Rpc,
) -> Option<&'static str> {
    let settlement = config.batch_settlement?;
    // The engine and its pricing assume Ethereum's 12-second blocks and price no L1 data or
    // operator fee: elsewhere the route stays off.
    if !crate::config::BATCH_CHAINS.contains(&config.chain_id) {
        return Some("chain_unsupported");
    }
    if config.mode == "simulate" || config.pause_signing {
        return Some("signing_paused");
    }
    if !config.batch.seal_stark().is_file() {
        return Some("seal_stark_missing");
    }
    if let Err(reason) = prover::checked_root_key(config) {
        return Some(reason);
    }
    let Ok(head) = rpc.head(config).await else {
        return Some("rpc_unavailable");
    };
    match rpc
        .call(
            config.pool,
            crate::domain::abi::SealPool::rootVerifierCall {},
            &head,
        )
        .await
    {
        Ok(verifier) if verifier == settlement => None,
        Ok(_) => Some("settlement_mismatch"),
        Err(_) => Some("rpc_unavailable"),
    }
}

/// Starts the batch route when it can run (`unavailable`): its store, its engine on every block,
/// and the admission the API hands batch submissions to.
pub async fn start(
    config: &crate::config::Config,
    rpc: &crate::transport::rpc::Rpc,
    db: deadpool_postgres::Pool,
    quote_key: [u8; 32],
    fee_key: crate::domain::stark::FeeKey,
    direct: Arc<crate::runtime::direct::Direct>,
) -> anyhow::Result<Option<Arc<Route>>> {
    if config.batch_settlement.is_none() {
        return Ok(None);
    }
    if let Some(reason) = unavailable(config, rpc).await {
        crate::runtime::direct::log("batch route off", json!({"reason":reason}));
        return Ok(None);
    }
    let store = store::Store::postgres(db, config);
    let statuses = Statuses::default();
    let signer = direct.batch_address();
    let load = direct.shared_load();
    let engine = engine::Engine::new(
        host::Live {
            config: config.clone(),
            rpc: rpc.clone(),
            direct,
        },
        store.clone(),
        statuses.clone(),
    );
    engine.load().await?;
    let report = engine.report.clone();
    let mut admission = admission::Admission::new(
        config.clone(),
        rpc.clone(),
        quote_key,
        crate::submission_keys()?,
        fee_key,
        store,
        statuses.clone(),
    );
    admission.load = Some(load);
    let wake = admission.wake.clone();
    let mut blocks = rpc.blocks();
    tokio::spawn(async move {
        let mut engine = engine;
        loop {
            if let Err(error) = engine.tick().await {
                crate::runtime::direct::log(
                    "batch engine waits",
                    json!({"error":error.to_string()}),
                );
            }
            // The next block, or a block's time without one. A `newRoot` slot admitted meanwhile
            // has its root committed at once: the next note could make it uncommittable.
            let until =
                tokio::time::Instant::now() + std::time::Duration::from_secs(engine::BLOCK_SECONDS);
            loop {
                tokio::select! {
                    changed = tokio::time::timeout_at(until, blocks.changed()) => {
                        if let Ok(Err(_)) = changed {
                            tokio::time::sleep_until(until).await;
                        }
                        break;
                    }
                    _ = wake.notified() => {
                        if let Err(error) = engine.commit_roots().await {
                            crate::runtime::direct::log(
                                "batch root commits wait",
                                json!({"error":error.to_string()}),
                            );
                        }
                    }
                }
            }
        }
    });
    crate::runtime::direct::log(
        "batch route ready",
        json!({
            "settlement": config.batch_settlement,
            "marginBps": config.batch.margin_bps,
            "threads": config.batch.threads,
            "aggregateTimeoutSeconds": config.batch.aggregate_timeout_seconds,
            "choiceSeconds": config.batch.choice_seconds(),
            "admissionSeconds": config.batch.admission_seconds(),
            "minimumWindowSeconds": config.batch.minimum_window_seconds(),
            "windows": windows(config),
        }),
    );
    Ok(Some(Arc::new(Route {
        statuses,
        admission,
        report,
        signer,
    })))
}
