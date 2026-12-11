//! The memo store as one feed: every backed memo after a cursor, with its bytes, in one answer.
//!
//! Receivers read all of it and try each memo with their own viewing key, so what a reader asks
//! for never depends on which payments are its own: every reader that is caught up sends the same
//! request. A caught-up read may wait for the next memo (`wait`), so a payment reaches an open app
//! as soon as it is backed. Waiting reads hold none of the service's request slots.

use std::{
    collections::HashMap,
    sync::{Arc, LazyLock, Mutex},
    time::Duration,
};

use axum::{
    Extension, Json,
    extract::{Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use tokio::{
    sync::{Semaphore, SemaphorePermit},
    time::{self, Instant},
};

use super::api::{Api, Client, fail};
use crate::storage::delivery::{self, Feed};

/// The longest a caught-up read waits: inside the service's 45-second request timeout and the 60
/// seconds a proxy usually allows.
pub const MAX_WAIT_SECONDS: u64 = 25;
/// Reads waiting at once, from all clients. Past it a read answers at once, as a plain poll does.
const WAITING: usize = 4096;
/// Reads one client address or Tor circuit may keep waiting.
const WAITING_PER_CLIENT: u32 = 2;

static WAITS: LazyLock<Semaphore> = LazyLock::new(|| Semaphore::new(WAITING));
static CLIENTS: LazyLock<Mutex<HashMap<Vec<u8>, u32>>> = LazyLock::new(Mutex::default);
/// An answer by write count, cursor and limit.
type Answer = (u64, i64, i64, Feed);
/// After a write, every reader waiting at the head asks the same question: the first answer, by
/// write count and cursor, serves the rest.
static LAST: LazyLock<tokio::sync::Mutex<Option<Answer>>> =
    LazyLock::new(tokio::sync::Mutex::default);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FeedQuery {
    #[serde(default)]
    after: i64,
    #[serde(default = "default_limit")]
    limit: i64,
    /// Seconds to wait for an envelope when none follows `after`; 0 answers at once.
    #[serde(default)]
    wait: u64,
}
fn default_limit() -> i64 {
    100
}

/// One waiting read of a client. Dropping it frees the client's turn.
struct Waiting {
    identity: Option<Vec<u8>>,
}
impl Drop for Waiting {
    fn drop(&mut self) {
        let Some(identity) = &self.identity else {
            return;
        };
        let mut clients = CLIENTS.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(count) = clients.get_mut(identity) {
            *count -= 1;
            if *count == 0 {
                clients.remove(identity);
            }
        }
    }
}

/// A turn to wait, unless the service or this client already has as many waiting as it may. Tor
/// clients that share one identity are bounded only together, by the service's total.
fn turn(client: Option<&Client>) -> Option<(SemaphorePermit<'static>, Waiting)> {
    let permit = WAITS.try_acquire().ok()?;
    let identity = client.filter(|c| !c.onion).map(|c| c.identity.clone());
    if let Some(identity) = &identity {
        let mut clients = CLIENTS.lock().unwrap_or_else(|p| p.into_inner());
        let count = clients.entry(identity.clone()).or_insert(0);
        if *count >= WAITING_PER_CLIENT {
            return None;
        }
        *count += 1;
    }
    Some((permit, Waiting { identity }))
}

async fn shared(
    store: &delivery::Store,
    version: u64,
    after: i64,
    limit: i64,
) -> anyhow::Result<Feed> {
    let mut last = LAST.lock().await;
    if let Some((v, a, l, feed)) = last.as_ref()
        && (*v, *a, *l) == (version, after, limit)
    {
        return Ok(feed.clone());
    }
    let feed = store.feed(after, limit).await?;
    *last = Some((version, after, limit, feed.clone()));
    Ok(feed)
}

fn unavailable() -> Response {
    fail(
        StatusCode::SERVICE_UNAVAILABLE,
        "Transfer delivery unavailable",
    )
}

/// `GET /memos/feed?after=&limit=&wait=`: the backed memos after `after`, at most `limit`, each
/// with its sequence, memo hash, block and bytes (base64), and the store's `head`. With `wait`, a
/// read that finds nothing waits up to that many seconds (at most 25) for the next memo.
pub async fn feed(
    State(api): State<Arc<Api>>,
    client: Option<Extension<Client>>,
    Query(query): Query<FeedQuery>,
) -> Response {
    if !(0..=9007199254740991).contains(&query.after)
        || !(1..=500).contains(&query.limit)
        || query.wait > MAX_WAIT_SECONDS
    {
        return fail(StatusCode::BAD_REQUEST, "Invalid feed request");
    }
    let Some(store) = &api.delivery else {
        return unavailable();
    };
    // Subscribed before the first read, so an envelope stored in between still wakes this one.
    let mut stored = delivery::stored();
    let Ok(page) = store.feed(query.after, query.limit).await else {
        return unavailable();
    };
    if query.wait == 0 || !page.entries.is_empty() || page.head < query.after {
        return Json(page).into_response();
    }
    let Some(_turn) = turn(client.as_deref()) else {
        return Json(page).into_response();
    };
    let deadline = Instant::now() + Duration::from_secs(query.wait);
    while let Ok(Ok(())) = time::timeout_at(deadline, stored.changed()).await {
        let version = *stored.borrow_and_update();
        match shared(store, version, query.after, query.limit).await {
            Ok(page) if !page.entries.is_empty() => return Json(page).into_response(),
            Ok(_) => {}
            Err(_) => return unavailable(),
        }
    }
    // Once more at the end, for a write another process made meanwhile.
    match store.feed(query.after, query.limit).await {
        Ok(page) => Json(page).into_response(),
        Err(_) => unavailable(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn client(identity: u8, onion: bool) -> Client {
        Client {
            identity: vec![identity; 32],
            prefixes: Vec::new(),
            onion,
        }
    }

    #[test]
    fn a_client_keeps_at_most_two_reads_waiting_and_tor_clients_share_the_total() {
        let alice = client(1, false);
        let first = turn(Some(&alice)).unwrap();
        let second = turn(Some(&alice)).unwrap();
        assert!(turn(Some(&alice)).is_none());
        // Another client is not held back by the first.
        let bob = turn(Some(&client(2, false))).unwrap();
        drop(first);
        let third = turn(Some(&alice)).unwrap();
        // Clients that share the one onion identity are bounded only by the total.
        let tor = client(3, true);
        let shared: Vec<_> = (0..5).map(|_| turn(Some(&tor)).unwrap()).collect();
        drop((second, third, bob, shared));
        assert!(CLIENTS.lock().unwrap().get(&vec![1; 32]).is_none());
    }
}
