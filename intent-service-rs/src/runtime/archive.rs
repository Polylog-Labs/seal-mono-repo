//! Keeps the memo store: promotes memos as the pool's history indexes the events that bind them,
//! deletes provisional memos past their hour, and copies the stores of configured peers.

use std::{sync::Arc, time::Duration};

use anyhow::Result;
use serde_json::json;
use tokio::time;

use super::direct::log;
use crate::{
    storage::delivery::{Source, Store},
    transport::{
        api::Api,
        archive::{self, Peer},
        rpc::now,
    },
};

const FOLLOW_SECONDS: u64 = 5;
const EXPIRE_SECONDS: u64 = 300;
const COPY_SECONDS: u64 = 300;
/// Pages of 100 memos copied from one peer per pass.
const COPY_PAGES: usize = 100;

/// Runs until the process stops. Does nothing without a memo store.
pub async fn run(api: Arc<Api>) {
    let Some(store) = api.delivery.clone() else {
        return;
    };
    let Ok(client) = archive::client() else {
        return;
    };
    let mut peers: Vec<Peer> = api
        .config
        .archive_peers
        .iter()
        .cloned()
        .map(Peer::new)
        .collect();
    let mut tick = time::interval(Duration::from_secs(FOLLOW_SECONDS));
    tick.set_missed_tick_behavior(time::MissedTickBehavior::Skip);
    let mut ticks = 0u64;
    loop {
        tick.tick().await;
        match store.promote(|hash| api.history.memo_block(hash)).await {
            Ok(0) => {}
            Ok(count) => log("memos backed", json!({"memos":count})),
            Err(_) => log(
                "memo promotion delayed",
                json!({"reason":"database unavailable"}),
            ),
        }
        if ticks.is_multiple_of(EXPIRE_SECONDS / FOLLOW_SECONDS) {
            match store.expire(now()).await {
                Ok(0) => {}
                Ok(records) => log("memos expired", json!({"records":records})),
                Err(_) => log(
                    "memo expiry delayed",
                    json!({"reason":"database unavailable"}),
                ),
            }
        }
        if ticks % (COPY_SECONDS / FOLLOW_SECONDS) == 1 {
            for peer in &mut peers {
                match copy(&api, &store, &client, peer).await {
                    Ok(0) => {}
                    Ok(records) => log(
                        "memos replicated",
                        json!({"peer":peer.url,"records":records}),
                    ),
                    Err(_) => log("memo replication delayed", json!({"peer":peer.url})),
                }
            }
        }
        ticks += 1;
    }
}

/// Copies what a peer has, each memo backed by this relayer's own history. Returns how many were
/// stored.
async fn copy(
    api: &Api,
    store: &Store,
    client: &reqwest::Client,
    peer: &mut Peer,
) -> Result<usize> {
    let mut stored = 0;
    for _ in 0..COPY_PAGES {
        let (entries, more) = peer.page(client).await?;
        if entries.is_empty() {
            break;
        }
        let (keep, next, waiting) = peer.select(&entries, |hash| api.history.memo_block(hash));
        for (entry, block) in keep {
            store
                .put(entry.memo_hash, &entry.memo, Source::Bound(block), now())
                .await?;
            stored += 1;
        }
        // Only once stored: a failed write is copied again on the next pass.
        peer.advance(next, waiting);
        if waiting.is_some() || !more {
            break;
        }
    }
    Ok(stored)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        domain::{abi::SealPool, relay::MEMO_BYTES},
        storage::delivery::SCHEMA,
        tests::{postgres::Database, support},
        transport::{history::History, rpc},
    };
    use alloy::{
        primitives::{B256, Bytes, keccak256},
        sol_types::SolEvent,
    };
    use std::sync::atomic::Ordering;

    #[tokio::test]
    #[ignore = "Starts a disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
    async fn memos_bound_past_the_history_pages_are_still_backed() {
        let database = Database::start();
        let pool = database.pool();
        pool.get()
            .await
            .unwrap()
            .batch_execute(SCHEMA)
            .await
            .unwrap();
        let store = Store { pool };
        let mut memo = vec![9; MEMO_BYTES];
        memo[0] = 2;
        let hash = keccak256(&memo);
        assert!(
            !store
                .put(hash, &memo, Source::Uploaded, now())
                .await
                .unwrap()
                .backed
        );
        // The pages hold one log, so the history stops keeping logs after the first range. The
        // Transact that binds the memo comes after it (#372).
        let config = support::config();
        let (rpc, chain, server) = support::mock().await;
        let span = rpc::MAX_LOG_SPAN;
        chain.block_number.store(3 * span, Ordering::SeqCst);
        let mut data = vec![0u8; 32 * 5];
        data[32 * 4..].copy_from_slice(hash.as_slice());
        let log = |block: u64, topic: B256, data: Bytes| {
            serde_json::json!({
                "address": config.pool, "blockNumber": format!("{block:#x}"),
                "blockHash": format!("0x{}", "aa".repeat(32)), "blockTimestamp": "0x384",
                "transactionHash": B256::with_last_byte(1), "transactionIndex": "0x0",
                "logIndex": "0x0", "topics": [topic], "data": data, "removed": false,
            })
        };
        chain.payment_logs.lock().unwrap().extend([
            log(5, B256::with_last_byte(7), Bytes::from_static(&[1])),
            log(
                2 * span + 1,
                SealPool::Transact::SIGNATURE_HASH,
                data.into(),
            ),
        ]);
        // A receipt can be processed after the indexer has already read its block.
        let mut late = memo.clone();
        late[1] = 10;
        let late_hash = keccak256(&late);
        let mut late_data = vec![0; 32 * 5];
        late_data[32 * 4..].copy_from_slice(late_hash.as_slice());
        chain.payment_logs.lock().unwrap().push(log(
            2 * span + 2,
            SealPool::Transact::SIGNATURE_HASH,
            late_data.into(),
        ));
        let history = History::new(config.pool, Some(1)).with_max_logs(1);
        history.refresh(&rpc).await.unwrap();
        assert_eq!(
            history.status(),
            Some(serde_json::json!({"through": span, "delayed": true}))
        );
        assert_eq!(
            store
                .promote(|hash| history.memo_block(hash))
                .await
                .unwrap(),
            1
        );
        let feed = store.feed(0, 10).await.unwrap();
        assert_eq!(feed.entries.len(), 1);
        assert_eq!(
            (feed.entries[0].memo_hash, feed.entries[0].block),
            (hash, (2 * span + 1) as i64)
        );
        store
            .put(late_hash, &late, Source::Relayed, now())
            .await
            .unwrap();
        assert_eq!(
            store
                .promote(|hash| history.memo_block(hash))
                .await
                .unwrap(),
            1
        );
        assert_eq!(
            store
                .promote(|hash| history.memo_block(hash))
                .await
                .unwrap(),
            0
        );
        let next = store.feed(feed.next, 10).await.unwrap();
        assert_eq!(next.entries.len(), 1);
        assert_eq!(next.entries[0].memo_hash, late_hash);
        server.abort();
    }
}
