//! Keeps the memo store: promotes memos as the pool's history indexes the events that bind them,
//! deletes provisional memos past their hour, and copies the stores of configured peers.

use std::{sync::Arc, time::Duration};

use anyhow::Result;
use serde_json::json;
use tokio::time;

use super::direct::log;
use crate::{
    storage::delivery::Store,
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
    let mut promoted = 0usize;
    loop {
        tick.tick().await;
        let (bound, total) = api.history.memos_from(promoted);
        if bound.is_empty() {
            promoted = total;
        } else {
            match store.promote(&bound).await {
                Ok(count) => {
                    promoted = total;
                    if count > 0 {
                        log("memos backed", json!({"memos":count}));
                    }
                }
                Err(_) => log(
                    "memo promotion delayed",
                    json!({"reason":"database unavailable"}),
                ),
            }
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
                .put(entry.memo_hash, &entry.memo, Some(block), now())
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
