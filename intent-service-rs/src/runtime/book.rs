//! Keeps the order hub's book truthful.
//!
//! An intent stops being fillable when it expires, is filled, or its owner spends one of the notes
//! its proof spends, which is how an intent is cancelled. Only the chain knows the last two, so the
//! book is read against it on a short interval: the adapter's `IntentFilled` logs since the last
//! sweep close filled intents, and an open intent with a spent nullifier is filled (its own log,
//! looked up by its id) or else cancelled. Safety never depends on this loop: the pool rejects a
//! dead intent whatever the book says. The loop only keeps solvers from wasting effort.

use std::{result::Result as StdResult, sync::Arc, time::Duration};

use alloy::{
    primitives::{Address, B256},
    sol_types::SolEvent,
};
use anyhow::{Result, ensure};
use serde_json::json;
use tokio::{task::JoinSet, time};

use crate::{
    domain::{
        abi::SealPool,
        auction::{Fill, IntentFilled, WireIntent, poolCall},
    },
    storage::book::{self, Open, Outcome},
    transport::{
        api::Api,
        rpc::{Head, Rpc},
    },
};

/// About one Ethereum block. A dead intent is visible in the book for at most this long.
const SWEEP_SECONDS: u64 = 12;
/// Sweeps between removals of long-closed intents.
const PRUNE_EVERY: u64 = 300;
const PAGE: i32 = 200;
/// Checks in flight at once. Each waits for the shared RPC rate limit at background priority, so a
/// long book is read as fast as the limit allows and never ahead of signing or admission.
const CONCURRENT_CHECKS: usize = 16;
/// How far back a fill is looked for: a little over the longest an intent may rest in the book
/// (`auction::MAX_LIFETIME_SECONDS`) on Ethereum, and from the deployment's first block where that
/// is later.
const FILL_LOOKBACK_BLOCKS: u64 = 230_000;

/// Confirms the configured adapter serves this pool. A hub must not publish intents for another.
pub async fn verify(api: &Api) -> Result<()> {
    let Some(adapter) = api.config.intent_adapter else {
        return Ok(());
    };
    let head = api.rpc.head(&api.config).await?;
    let pool = api.rpc.call(adapter, poolCall {}, &head).await?;
    ensure!(
        pool == api.config.pool,
        "Intent adapter serves another pool"
    );
    Ok(())
}

pub async fn run(api: Arc<Api>) {
    let Some(adapter) = api.config.intent_adapter else {
        return;
    };
    tokio::join!(super::order_peers::follow(&api), sweep_loop(&api, adapter));
}

async fn sweep_loop(api: &Arc<Api>, adapter: Address) {
    let mut sweeps = 0u64;
    // The last block whose fills were read.
    let mut scanned: Option<u64> = None;
    loop {
        // A failed sweep leaves every intent as it was and is retried on the next interval.
        let swept = sweep(api, adapter, &mut scanned).await;
        api.health.swept(swept.err());
        if let Err(stage) = swept {
            super::direct::log("book_sweep_failed", json!({ "stage": stage }));
        }
        sweeps += 1;
        if sweeps.is_multiple_of(PRUNE_EVERY) {
            let _ = book::prune(&api.db).await;
        }
        time::sleep(Duration::from_secs(SWEEP_SECONDS)).await;
    }
}

/// The first block a fill of an intent open at `head` can be in.
fn lookback(api: &Api, head: &Head) -> u64 {
    head.number
        .saturating_sub(FILL_LOOKBACK_BLOCKS)
        .max(api.config.deployment_block.unwrap_or(0))
}

/// `IntentFilled` of `adapter`, of the intent `id` alone when given, over blocks `from` to `to`.
async fn fills(
    rpc: &Rpc,
    adapter: Address,
    id: Option<B256>,
    from: u64,
    to: u64,
) -> Result<Vec<Fill>> {
    let mut topics = vec![json!(IntentFilled::SIGNATURE_HASH)];
    if let Some(id) = id {
        topics.push(json!(id));
    }
    let filter = json!({"address": adapter, "topics": topics});
    let logs = rpc.logs(&filter, from, to).await?;
    Ok(Fill::from_logs(adapter, &logs))
}

/// What became of an open intent whose proof spends `nullifiers`, at `head`: `None` while both
/// are unspent, else its fill or, without one, its cancellation.
pub(crate) async fn outcome(
    api: &Api,
    rpc: &Rpc,
    adapter: Address,
    head: &Head,
    id: B256,
    nullifiers: &[B256; 2],
) -> Result<Option<Outcome>> {
    let mut spent = false;
    for nullifier in nullifiers {
        spent |= rpc
            .call(
                api.config.pool,
                SealPool::nullifierSpentCall(*nullifier),
                head,
            )
            .await?;
    }
    if !spent {
        return Ok(None);
    }
    let found = fills(rpc, adapter, Some(id), lookback(api, head), head.number).await?;
    Ok(Some(match found.into_iter().find(|fill| fill.id == id) {
        Some(fill) => Outcome::Filled(fill.wire()),
        None => Outcome::Cancelled,
    }))
}

/// The nullifiers a stored intent's proof spends.
pub(crate) fn nullifiers(intent: &serde_json::Value) -> Result<[B256; 2]> {
    let intent: WireIntent = serde_json::from_value(intent.clone())?;
    intent.nullifiers()
}

/// Fails with the step that failed: `chain_head` or `fill_logs` (the RPC), or `book_read` (the
/// database).
async fn sweep(
    api: &Arc<Api>,
    adapter: Address,
    scanned: &mut Option<u64>,
) -> StdResult<(), &'static str> {
    let rpc = api.rpc.background();
    let head = Arc::new(rpc.head(&api.config).await.map_err(|_| "chain_head")?);
    // Fills since the last sweep close their intents first, so a spent nullifier below is rarely
    // a fill.
    let from = scanned.map_or_else(|| lookback(api, &head), |last| last + 1);
    if from <= head.number {
        let found = fills(&rpc, adapter, None, from, head.number)
            .await
            .map_err(|_| "fill_logs")?;
        for fill in found {
            let _ = book::close(&api.db, fill.id, &Outcome::Filled(fill.wire())).await;
        }
        *scanned = Some(head.number);
    }
    let mut after = 0;
    loop {
        let page = book::page(&api.db, api.config.chain_id, adapter, after, PAGE)
            .await
            .map_err(|_| "book_read")?;
        let Some(last) = page.last() else {
            return Ok(());
        };
        after = last.sequence;
        let mut pending = page.into_iter();
        let mut checks = JoinSet::new();
        loop {
            while checks.len() < CONCURRENT_CHECKS
                && let Some(open) = pending.next()
            {
                let (api, rpc, head) = (api.clone(), rpc.clone(), head.clone());
                checks.spawn(async move {
                    // An intent whose state cannot be read now is left open for the next sweep.
                    if let Ok(Some(outcome)) = judge(&api, &rpc, adapter, &head, &open).await {
                        let _ = book::close(&api.db, open.id, &outcome).await;
                    }
                });
            }
            if checks.join_next().await.is_none() {
                break;
            }
        }
    }
}

/// Decides whether an open intent must leave the book. `None` keeps it.
async fn judge(
    api: &Api,
    rpc: &Rpc,
    adapter: Address,
    head: &Head,
    open: &Open,
) -> Result<Option<Outcome>> {
    if i64::try_from(head.timestamp)? > open.expires_at {
        return Ok(Some(Outcome::Expired));
    }
    outcome(api, rpc, adapter, head, open.id, &nullifiers(&open.intent)?).await
}
