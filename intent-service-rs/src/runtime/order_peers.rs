//! Pull public orders from operator-selected neighbors. An admitted order is served from our
//! own book, so the next hop can read it even after its publisher goes offline.
use std::{collections::HashMap, sync::Arc, time::Duration};

use alloy::primitives::{Address, B256};
use anyhow::{Result, ensure};
use reqwest::Client;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::{
    sync::Semaphore,
    task::JoinSet,
    time::{self, Instant},
};

use crate::{
    domain::auction::MAX_INTENT_BYTES,
    transport::{api::Api, archive, book, rpc::now, wire},
};

const PAGE: usize = 16;
const MAX_BYTES: usize = PAGE * (MAX_INTENT_BYTES + 512) + 512;
const POLL: Duration = Duration::from_secs(2);
const REPAIR: Duration = Duration::from_secs(30);
/// Seconds a refused order is left alone before admission sees it again: a minute after a
/// refusal that may clear soon (an RPC outage, a full book), ten after any other.
const RETRY_UNAVAILABLE: u64 = 60;
const RETRY_REFUSED: u64 = 600;
/// Refusals remembered per peer. Past this, a refusal is not remembered until older ones lapse.
const MAX_REFUSALS: usize = 4_096;

/// Orders this hub refused from one peer, by the ID the peer listed them under, and until when
/// they are skipped. The repair cursor revisits the peer's whole book, and an order refused after
/// admission has read the chain costs a head read, `validate` and often the price feeds: without
/// this, a book this hub cannot take (a higher minimum, a full pair, orders already filled here)
/// would hold the background RPC budget at its limit. Kept per peer, so a peer that lists other
/// orders' IDs over junk can only make this hub skip that peer's own copies.
#[derive(Default)]
struct Refusals(HashMap<B256, u64>);

impl Refusals {
    fn skip(&self, id: &B256, time: u64) -> bool {
        self.0.get(id).is_some_and(|until| *until > time)
    }

    /// Records what admission answered for `id`. Returns whether it is a new refusal.
    fn answered(&mut self, id: B256, status: axum::http::StatusCode, time: u64) -> bool {
        if status.is_success() {
            self.0.remove(&id);
            return false;
        }
        if self.0.len() >= MAX_REFUSALS {
            self.0.retain(|_, until| *until > time);
        }
        if self.0.len() >= MAX_REFUSALS && !self.0.contains_key(&id) {
            return false;
        }
        let wait = if status.is_server_error() {
            RETRY_UNAVAILABLE
        } else {
            RETRY_REFUSED
        };
        self.0
            .insert(id, time + wait)
            .is_none_or(|until| until <= time)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Page {
    #[serde(default)]
    public_url: Option<String>,
    chain_id: String,
    adapter: Address,
    next: String,
    intents: Vec<Value>,
}

impl Page {
    fn cursor(&self, after: i64, chain: u64, adapter: Address) -> Result<i64> {
        ensure!(
            self.chain_id == chain.to_string() && self.adapter == adapter,
            "Different deployment"
        );
        let next = self.next.parse::<i64>()?;
        ensure!(self.intents.len() <= PAGE && next >= after, "Invalid page");
        let mut previous = after;
        for row in &self.intents {
            let sequence = row["sequence"]
                .as_str()
                .unwrap_or_default()
                .parse::<i64>()?;
            ensure!(previous < sequence && sequence <= next, "Invalid sequence");
            previous = sequence;
        }
        // The peer can advance past expired rows without sending them.
        Ok(next)
    }
}

async fn copy_page(
    api: &Api,
    client: &Client,
    peer: &str,
    adapter: Address,
    after: i64,
    budget: &Semaphore,
    refusals: &mut Refusals,
) -> Result<i64> {
    let url = format!("{peer}/relay/intents?after={after}&limit={PAGE}");
    let (status, bytes) = archive::get_bytes(client, &url, MAX_BYTES).await?;
    ensure!(status == 200, "Peer unavailable");
    let page: Page = wire::parse(&bytes, MAX_BYTES)?;
    let next = page.cursor(after, api.config.chain_id, adapter)?;
    // Publish only the origin the operator explicitly advertises on that same connection.
    {
        let mut neighbors = api.intent_neighbors.lock().expect("intent neighbors");
        if page.public_url.as_deref() == Some(peer) {
            neighbors.insert(peer.to_owned(), std::time::Instant::now());
        } else {
            neighbors.remove(peer);
        }
    }
    let rpc = api.rpc.background();
    let mut refused = 0;
    for entry in page.intents {
        let Some(id) = entry["id"].as_str().and_then(|s| s.parse::<B256>().ok()) else {
            continue;
        };
        if refusals.skip(&id, now()) {
            continue;
        }
        let body = serde_json::to_vec(&entry["intent"])?;
        // Sharing a semaphore caps proof checks across peers. Network reads hold no permits.
        let _permit = budget.acquire().await?;
        // A refused order cannot block later rows. Reconciliation revisits it once its wait ends.
        let answer = book::admit(api, &rpc, &body, book::Publisher::Peer(id)).await;
        if refusals.answered(id, answer.status(), now()) {
            refused += 1;
        }
    }
    if refused > 0 {
        super::direct::log(
            "intent peer orders refused",
            json!({"peer":peer,"refused":refused}),
        );
    }
    Ok(next)
}

/// A live cursor follows new listings while a second pass recovers missed admissions,
/// rows committed out of sequence, and peers restarted with a fresh database.
struct Cursors {
    live: i64,
    repair: i64,
    repair_at: Instant,
}

impl Cursors {
    fn repaired(&mut self, next: i64, now: Instant) {
        if next == self.repair {
            // The peer has nothing above this sequence. It may have reset its database.
            self.live = next;
        }
        if next >= self.live {
            self.repair = 0;
            self.repair_at = now + REPAIR;
        } else {
            self.repair = next;
        }
    }
}

async fn follow_one(
    api: Arc<Api>,
    client: Client,
    peer: String,
    adapter: Address,
    budget: Arc<Semaphore>,
) {
    let mut cursors = Cursors {
        live: 0,
        repair: 0,
        repair_at: Instant::now() + REPAIR,
    };
    let mut refusals = Refusals::default();
    let mut delay = POLL;
    loop {
        let live = copy_page(
            &api,
            &client,
            &peer,
            adapter,
            cursors.live,
            &budget,
            &mut refusals,
        )
        .await;
        match live {
            Ok(next) => {
                if delay > POLL {
                    super::direct::log("intent peer connected", json!({"peer":peer}));
                }
                cursors.live = next;
                delay = POLL;
                if cursors.live > 0
                    && Instant::now() >= cursors.repair_at
                    && let Ok(next) = copy_page(
                        &api,
                        &client,
                        &peer,
                        adapter,
                        cursors.repair,
                        &budget,
                        &mut refusals,
                    )
                    .await
                {
                    cursors.repaired(next, Instant::now());
                }
            }
            Err(_) => {
                api.intent_neighbors
                    .lock()
                    .expect("intent neighbors")
                    .remove(&peer);
                if delay == POLL {
                    super::direct::log("intent peer unavailable", json!({"peer":peer}));
                }
                delay = (delay * 2).min(Duration::from_secs(30));
            }
        }
        time::sleep(delay).await;
    }
}

pub async fn follow(api: &Arc<Api>) {
    let Some(adapter) = api.config.intent_adapter else {
        return;
    };
    if api.config.intent_peers.is_empty() {
        return;
    }
    let Ok(client) = archive::client() else {
        super::direct::log(
            "intent peering unavailable",
            json!({"reason":"HTTP client initialization failed"}),
        );
        return;
    };
    let budget = Arc::new(Semaphore::new(2));
    let mut workers = JoinSet::new();
    for peer in &api.config.intent_peers {
        workers.spawn(follow_one(
            api.clone(),
            client.clone(),
            peer.clone(),
            adapter,
            budget.clone(),
        ));
    }
    super::direct::log(
        "following intent peers",
        json!({"peers":api.config.intent_peers.len()}),
    );
    while workers.join_next().await.is_some() {}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catch_up_and_repair_preserve_live_progress_and_recover_peer_resets() {
        let now = Instant::now();
        let mut cursors = Cursors {
            live: 60,
            repair: 0,
            repair_at: now,
        };
        cursors.repaired(16, now);
        assert_eq!(
            (cursors.live, cursors.repair, cursors.repair_at),
            (60, 16, now)
        );
        cursors.repaired(60, now);
        assert_eq!(
            (cursors.live, cursors.repair, cursors.repair_at),
            (60, 0, now + REPAIR)
        );
        // After a database reset the peer serves only sequences 1..5.
        cursors.repaired(5, now + REPAIR);
        cursors.repaired(5, now + REPAIR);
        assert_eq!((cursors.live, cursors.repair), (5, 0));
    }

    #[test]
    fn refused_orders_wait_before_admission_sees_them_again() {
        use axum::http::StatusCode;
        let mut refusals = Refusals::default();
        let (bad, busy, good) = (
            B256::repeat_byte(1),
            B256::repeat_byte(2),
            B256::repeat_byte(3),
        );
        assert!(refusals.answered(bad, StatusCode::UNPROCESSABLE_ENTITY, 100));
        assert!(refusals.answered(busy, StatusCode::SERVICE_UNAVAILABLE, 100));
        assert!(!refusals.answered(good, StatusCode::OK, 100));
        // A second refusal of an order still waiting is not a new one.
        assert!(!refusals.answered(bad, StatusCode::UNPROCESSABLE_ENTITY, 101));
        assert!(refusals.skip(&bad, 100 + RETRY_UNAVAILABLE));
        assert!(!refusals.skip(&busy, 100 + RETRY_UNAVAILABLE));
        assert!(!refusals.skip(&good, 100));
        assert!(!refusals.skip(&bad, 101 + RETRY_REFUSED));
        // An order admitted later is forgotten.
        assert!(!refusals.answered(busy, StatusCode::OK, 200));
        assert!(!refusals.0.contains_key(&busy));
        // The memory is bounded, and lapsed refusals make room.
        let mut full = Refusals::default();
        for index in 0..MAX_REFUSALS as u64 {
            let id = B256::from(alloy::primitives::U256::from(index + 10));
            assert!(full.answered(id, StatusCode::SERVICE_UNAVAILABLE, 0));
        }
        assert!(!full.answered(bad, StatusCode::UNPROCESSABLE_ENTITY, 1));
        assert!(!full.skip(&bad, 1));
        assert!(full.answered(bad, StatusCode::UNPROCESSABLE_ENTITY, RETRY_UNAVAILABLE));
        assert_eq!(full.0.len(), 1);
    }

    #[test]
    fn cursors_are_local_to_a_deployment_and_allow_expiry_gaps() {
        let mut page = Page {
            public_url: None,
            chain_id: "42".into(),
            adapter: Address::ZERO,
            next: "15".into(),
            intents: vec![json!({"sequence":"12"}), json!({"sequence":"14"})],
        };
        assert_eq!(page.cursor(10, 42, Address::ZERO).unwrap(), 15);
        assert!(page.cursor(10, 1, Address::ZERO).is_err());
        assert!(page.cursor(10, 42, Address::repeat_byte(1)).is_err());
        for bad in ["9", "12", "16"] {
            page.intents[1]["sequence"] = json!(bad);
            assert!(page.cursor(10, 42, Address::ZERO).is_err());
        }
        page.intents.clear();
        assert_eq!(page.cursor(10, 42, Address::ZERO).unwrap(), 15);
        assert!(page.cursor(16, 42, Address::ZERO).is_err());
    }
}
