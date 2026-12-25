//! Keeps the memo store: promotes memos as the pool's history indexes the events that bind them,
//! deletes provisional memos once that history has read past their hour, and copies the stores
//! of configured peers.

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
        keep(
            &api,
            &store,
            ticks.is_multiple_of(EXPIRE_SECONDS / FOLLOW_SECONDS),
        )
        .await;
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

/// Promotes the provisional memos the pool history backs and, when `expire`, deletes those whose
/// hour ended by the time the history has read to (`expiry_time`). That time is taken before the
/// promotion, so every memo an event read by then binds is backed before anything is deleted
/// against it. Nothing is deleted while the history is not current: after a restart, during its
/// first read from the deployment block, or after a failed read. A memo nothing binds expires once
/// the history has read past its hour.
async fn keep(api: &Api, store: &Store, expire: bool) {
    let time = expiry_time(api);
    match store.promote(|hash| api.history.memo_block(hash)).await {
        Ok(0) => {}
        Ok(count) => log("memos backed", json!({"memos":count})),
        Err(_) => {
            log(
                "memo promotion delayed",
                json!({"reason":"database unavailable"}),
            );
            return;
        }
    }
    let Some(time) = time.filter(|_| expire) else {
        return;
    };
    match store.expire(time).await {
        Ok(0) => {}
        Ok(records) => log("memos expired", json!({"records":records})),
        Err(_) => log(
            "memo expiry delayed",
            json!({"reason":"database unavailable"}),
        ),
    }
}

/// The time provisional memos expire against: when the last finalized block the pool history read
/// was produced, once it is current (`History::indexed_time`). Without a deployment block there is
/// no history to wait for, so the clock; Ethereum and Base refuse to start without one.
fn expiry_time(api: &Api) -> Option<u64> {
    match api.config.deployment_block {
        Some(_) => api.history.indexed_time(),
        None => Some(now()),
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
        storage::delivery::{PROVISIONAL_SECONDS, SCHEMA},
        tests::{postgres::Database, support},
        transport::{history::History, rpc},
    };
    use alloy::{
        primitives::{Address, B256, Bytes, keccak256},
        sol_types::SolEvent,
    };
    use serde_json::Value;
    use std::sync::atomic::Ordering;

    /// A memo of its own: `byte` in its bytes.
    fn memo(byte: u8) -> (B256, Vec<u8>) {
        let mut memo = vec![byte; MEMO_BYTES];
        memo[0] = 2;
        (keccak256(&memo), memo)
    }

    /// The finalized `Transact` at `block` that binds `memo`, as an RPC answers it.
    fn binding(pool: Address, block: u64, memo: B256) -> Value {
        let mut data = vec![0u8; 32 * 5];
        data[32 * 4..].copy_from_slice(memo.as_slice());
        json!({
            "address": pool, "blockNumber": format!("{block:#x}"),
            "blockHash": format!("0x{}", "aa".repeat(32)), "blockTimestamp": "0x384",
            "transactionHash": B256::with_last_byte(1), "transactionIndex": "0x0",
            "logIndex": "0x0", "topics": [SealPool::Transact::SIGNATURE_HASH],
            "data": Bytes::from(data), "removed": false,
        })
    }

    /// A service with a deployment block on `rpc`, keeping its memos in a new store on `database`.
    async fn service(database: &Database, rpc: &rpc::Rpc) -> (Arc<Api>, Store) {
        let pool = database.pool();
        pool.get()
            .await
            .unwrap()
            .batch_execute(SCHEMA)
            .await
            .unwrap();
        let store = Store { pool };
        let mut config = support::config();
        config.deployment_block = Some(1);
        let mut api = Api::new(config, rpc.clone(), store.pool.clone(), [7; 32], [8; 32]);
        api.delivery = Some(store.clone());
        (Arc::new(api), store)
    }

    #[tokio::test]
    #[ignore = "Starts a disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
    async fn a_restart_keeps_a_relayed_memo_until_the_history_backs_it() {
        let database = Database::start();
        let (rpc, chain, server) = support::mock().await;
        let (api, store) = service(&database, &rpc).await;
        // The memo was stored at its payment's receipt, over an hour before this start, and the
        // Transact that binds it is finalized.
        let (hash, bytes) = memo(9);
        let receipt = now() - PROVISIONAL_SECONDS - 100;
        store
            .put(hash, &bytes, Source::Relayed, receipt)
            .await
            .unwrap();
        chain
            .block_number
            .store(3 * rpc::MAX_LOG_SPAN, Ordering::SeqCst);
        chain
            .payment_logs
            .lock()
            .unwrap()
            .push(binding(api.config.pool, 5, hash));
        // The store's upkeep starts before the history has read anything. Its first pass promotes
        // and is due to expire.
        let upkeep = tokio::spawn(run(api.clone()));
        time::sleep(Duration::from_secs(1)).await;
        // An upload meanwhile deletes nothing either.
        let (upload, upload_bytes) = memo(10);
        store
            .put(upload, &upload_bytes, Source::Uploaded, now())
            .await
            .unwrap();
        assert_eq!(
            store.get(hash, receipt).await.unwrap(),
            Some(bytes),
            "deleted before the history read the event that binds it"
        );
        // Once the history has read the event, the next pass backs the memo.
        api.history.refresh(&rpc).await.unwrap();
        let mut backed = false;
        for _ in 0..100 {
            let feed = store.feed(0, 10).await.unwrap();
            if feed.entries.iter().any(|entry| entry.memo_hash == hash) {
                backed = true;
                break;
            }
            time::sleep(Duration::from_millis(100)).await;
        }
        assert!(backed);
        upkeep.abort();
        server.abort();
    }

    #[tokio::test]
    #[ignore = "Starts a disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
    async fn memos_expire_only_once_the_current_history_has_read_their_hour() {
        let database = Database::start();
        let (rpc, chain, server) = support::mock().await;
        let (api, store) = service(&database, &rpc).await;
        let span = rpc::MAX_LOG_SPAN;
        // An upload nothing binds and a relayed payment's memo bound at block 5, each past its
        // hour by the clock.
        let stored = now() - 2 * PROVISIONAL_SECONDS;
        let hour = stored + PROVISIONAL_SECONDS;
        let (junk, junk_bytes) = memo(9);
        store
            .put(junk, &junk_bytes, Source::Uploaded, stored)
            .await
            .unwrap();
        let (paid, paid_bytes) = memo(10);
        store
            .put(paid, &paid_bytes, Source::Relayed, stored)
            .await
            .unwrap();
        chain
            .payment_logs
            .lock()
            .unwrap()
            .push(binding(api.config.pool, 5, paid));
        let waiting = async |hash: B256| store.get(hash, stored).await.unwrap().is_some();
        // Nothing read yet, as after a restart: nothing expires.
        keep(&api, &store, true).await;
        assert!(waiting(junk).await && waiting(paid).await);
        // The history has read up to a block produced before the hour ended: the bound memo is
        // backed, the upload kept.
        chain.head_at(span, hour - 1);
        api.history.refresh(&rpc).await.unwrap();
        keep(&api, &store, true).await;
        assert!(waiting(junk).await);
        assert_eq!(store.feed(0, 10).await.unwrap().entries[0].memo_hash, paid);
        // A read that fails after passing the hour leaves the history delayed: nothing expires.
        chain.block_number.store(3 * span, Ordering::SeqCst);
        let mut removed = binding(api.config.pool, 2 * span + 1, B256::repeat_byte(3));
        removed["removed"] = json!(true);
        chain.payment_logs.lock().unwrap().push(removed);
        assert!(api.history.refresh(&rpc).await.is_err());
        keep(&api, &store, true).await;
        assert!(waiting(junk).await);
        // Current again and past the hour: the upload expires on the next expiry pass.
        chain.payment_logs.lock().unwrap().pop();
        api.history.refresh(&rpc).await.unwrap();
        keep(&api, &store, false).await;
        assert!(waiting(junk).await);
        keep(&api, &store, true).await;
        assert!(!waiting(junk).await);
        assert_eq!(store.feed(0, 10).await.unwrap().entries.len(), 1);
        server.abort();
    }

    #[tokio::test]
    #[ignore = "Starts a disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
    async fn a_restart_keeps_a_bound_memo_past_its_hour() {
        let database = Database::start();
        let (rpc, chain, server) = support::mock().await;
        let (api, store) = service(&database, &rpc).await;
        // A relayed payment's memo stored two hours ago, and the finalized Transact that binds it.
        let (hash, bytes) = memo(11);
        let receipt = now() - 2 * PROVISIONAL_SECONDS;
        store
            .put(hash, &bytes, Source::Relayed, receipt)
            .await
            .unwrap();
        chain
            .payment_logs
            .lock()
            .unwrap()
            .push(binding(api.config.pool, 5, hash));
        // One read, as the first after a restart, indexes the event and passes the memo's hour.
        chain.head_at(3 * rpc::MAX_LOG_SPAN, now());
        api.history.refresh(&rpc).await.unwrap();
        assert!(api.history.indexed_time().unwrap() >= receipt + PROVISIONAL_SECONDS);
        // The expiry pass backs the memo before it deletes anything against that time.
        keep(&api, &store, true).await;
        let feed = store.feed(0, 10).await.unwrap();
        assert!(
            feed.entries.iter().any(|entry| entry.memo_hash == hash),
            "deleted instead of backed"
        );
        server.abort();
    }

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
