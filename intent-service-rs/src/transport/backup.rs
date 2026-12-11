//! `/archive/backup/*`, also served as `/backup/*`: encrypted account backups (see
//! `storage::backup`). Under `/archive/` they pass any proxy set up from the relayer guide, which
//! forwards `/archive/` with a body limit that fits one copy; the paths below name `/backup/`.
//!
//! - `GET  /backup/info` — format, the one bucket size and the peers this relayer reads through.
//! - `GET  /backup/{id}` — one slot: `stored` (data, signature, erase commitment) or `erased`
//!   (the token that erased it). A slot this relayer lacks is asked of its peers and returned if it
//!   verifies; `?local` asks this relayer only, as peers do.
//! - `POST /backup/{id}` — `{data, signature, erase}`, signed by the slot's own key; needs proof
//!   of work (`x-seal-work`). Slots are written once; the same write again is a retry.
//! - `POST /backup/{id}/erase` — `{token}`: erases the copy whose erase commitment it opens.
//!
//! There is no index: slots are never listed, and nothing here records when or in what order
//! they were written.

use super::super::{
    runtime::{backup::read_through, direct},
    storage::backup::{self, EraseError, Put, PutError, Refusal, Store, Write},
};
use super::{
    api::{Api, Client, fail},
    rpc::now,
};
use axum::{
    Extension, Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Path, RawQuery, Request, State},
    http::{HeaderMap, StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::Deserialize;
use serde_json::json;
use std::{
    num::NonZeroUsize,
    sync::{Arc, Mutex},
};

/// New copies one client may store a day. The app uploads about four.
const COPIES_PER_DAY: u32 = 64;
/// New copies a day for the Tor clients that share one identity, together.
const SHARED_COPIES_PER_DAY: u32 = 512;
/// The most recently active copy quotas retained during the day.
const MAX_COPY_CLIENTS: usize = 65_536;

/// New copies stored today, per client, so no client fills the store. Kept in memory only, by the
/// same keyed hash the other limits use.
pub struct CopyQuota {
    day: u64,
    stored: lru::LruCache<Vec<u8>, u32>,
}

impl Default for CopyQuota {
    fn default() -> Self {
        Self {
            day: 0,
            stored: lru::LruCache::new(NonZeroUsize::new(MAX_COPY_CLIENTS).unwrap()),
        }
    }
}

impl CopyQuota {
    /// Takes one copy from the day's quota of `identity`. False when it is spent.
    fn take(&mut self, identity: &[u8], shared: bool, time: u64) -> bool {
        let day = time / 86_400;
        if self.day != day {
            self.day = day;
            self.stored.clear();
        }
        let limit = if shared {
            SHARED_COPIES_PER_DAY
        } else {
            COPIES_PER_DAY
        };
        let count = self.stored.get_or_insert_mut(identity.to_vec(), || 0);
        if *count >= limit {
            return false;
        }
        *count += 1;
        true
    }
    fn reserve(&mut self, client: &Client, time: u64) -> bool {
        if !self.take(&client.identity, client.onion, time) {
            return false;
        }
        if client.prefixes.iter().any(|(key, factor)| {
            self.stored.peek(key).copied().unwrap_or(0) >= COPIES_PER_DAY * factor
        }) {
            self.refund(&client.identity, time);
            return false;
        }
        for (key, _) in &client.prefixes {
            *self.stored.get_or_insert_mut(key.clone(), || 0) += 1;
        }
        true
    }
    fn release(&mut self, client: &Client, time: u64) {
        self.refund(&client.identity, time);
        for (key, _) in &client.prefixes {
            self.refund(key, time);
        }
    }

    /// Gives back a copy that was not stored anew: a retry, or one the store refused.
    fn refund(&mut self, identity: &[u8], time: u64) {
        if self.day == time / 86_400
            && let Some(count) = self.stored.get_mut(identity)
        {
            *count = count.saturating_sub(1);
        }
    }
}

/// The backup store and the relayers it reads through to.
#[derive(Clone)]
pub struct Backups {
    pub store: Store,
    pub peers: Vec<String>,
    pub quota: Arc<Mutex<CopyQuota>>,
}

impl Backups {
    pub fn new(store: Store, peers: Vec<String>) -> Self {
        Self {
            store,
            peers,
            quota: Arc::default(),
        }
    }
}

/// Where the backup routes are served: the app and peers use the first.
pub const BASES: [&str; 2] = ["/archive/backup", "/backup"];

pub fn routes() -> Router<Arc<Api>> {
    BASES.into_iter().fold(Router::new(), |router, base| {
        router
            .route(&format!("{base}/info"), get(info))
            .route(
                &format!("{base}/{{id}}"),
                get(slot)
                    .post(write)
                    .layer(DefaultBodyLimit::max(backup::MAX_BODY)),
            )
            .route(&format!("{base}/{{id}}/erase"), post(erase))
    })
}

/// Whether a request reads one backup slot.
pub fn is_path(request: &Request) -> bool {
    let path = request.uri().path();
    BASES
        .iter()
        .filter_map(|base| path.strip_prefix(base)?.strip_prefix('/'))
        .any(backup::valid_id)
}

fn unavailable() -> Response {
    fail(
        StatusCode::SERVICE_UNAVAILABLE,
        "Account backup unavailable",
    )
}

async fn info(State(api): State<Arc<Api>>) -> Response {
    let Some(backups) = &api.backup else {
        return unavailable();
    };
    let health = backups.store.health().await;
    Json(json!({
        "format": backup::FORMAT,
        "bucket": backup::BUCKET,
        "peers": backups.peers,
        "readable": health["readable"],
        "writable": health["writable"],
    }))
    .into_response()
}

async fn slot(
    State(api): State<Arc<Api>>,
    Path(id): Path<String>,
    RawQuery(query): RawQuery,
) -> Response {
    let Some(backups) = &api.backup else {
        return unavailable();
    };
    if !backup::valid_id(&id) {
        return fail(StatusCode::BAD_REQUEST, "Invalid backup slot");
    }
    match backups.store.get(&id).await {
        Ok(Some(slot)) => Json(slot.to_json(&id)).into_response(),
        Ok(None) => {
            // A peer asking for itself, or nobody to ask.
            let local = query.as_deref() == Some("local") || backups.peers.is_empty();
            match if local {
                None
            } else {
                read_through(&backups.peers, &id).await
            } {
                Some(slot) => Json(slot.to_json(&id)).into_response(),
                None => fail(StatusCode::NOT_FOUND, "No backup here"),
            }
        }
        Err(_) => unavailable(),
    }
}

async fn write(
    State(api): State<Arc<Api>>,
    Extension(client): Extension<Client>,
    Path(id): Path<String>,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(backups) = &api.backup else {
        return unavailable();
    };
    if !backup::valid_id(&id) {
        return fail(StatusCode::BAD_REQUEST, "Invalid backup slot");
    }
    // The backup store spends the work itself, durably, in the same transaction as the write.
    let Some(work) = api.admitted(&headers, uri.path(), &body) else {
        return api.work_required();
    };
    let (stamp, expiry) = (work.digest.to_vec(), work.expiry as i64);
    let refused = |refusal: Refusal| {
        let status = match refusal {
            Refusal::Malformed => StatusCode::BAD_REQUEST,
            Refusal::Unsigned => StatusCode::FORBIDDEN,
            Refusal::Taken => StatusCode::CONFLICT,
        };
        (status, Json(json!({"error": refusal.message()}))).into_response()
    };
    let write = match Write::parse(&id, &body) {
        Ok(write) => write,
        Err(refusal) => return refused(refusal),
    };
    let time = now();
    let quota = || backups.quota.lock().expect("quota mutex");
    if !quota().reserve(&client, time) {
        return fail(
            StatusCode::TOO_MANY_REQUESTS,
            "This client stored as many backups today as it may",
        );
    }
    if let Some(response) = api.admit_backup_attempt(&client) {
        quota().release(&client, time);
        return response;
    }
    let result = backups
        .store
        .put(&write, Some((&stamp, expiry)), time)
        .await;
    if !matches!(result, Ok(Put::Stored)) {
        quota().release(&client, time);
    }
    if result.is_ok() {
        // The store spent the work; it counts as load like any other admitted write.
        api.record_load();
    }
    match result {
        Ok(put) => {
            // The slot is not logged, nor when it was written.
            if put == Put::Stored {
                direct::log("account backup stored", json!({"bytes":write.data.len()}));
            }
            Json(json!({"stored":true})).into_response()
        }
        Err(PutError::Refused(refusal)) => refused(refusal),
        Err(PutError::Reused) => {
            let mut challenge = api.challenge();
            challenge["error"] = json!("This proof of work was already used");
            (StatusCode::PRECONDITION_REQUIRED, Json(challenge)).into_response()
        }
        Err(PutError::Full) => fail(
            StatusCode::INSUFFICIENT_STORAGE,
            "Backup storage on this relayer is full",
        ),
        Err(PutError::Unavailable) => unavailable(),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Erase {
    token: String,
}

async fn erase(State(api): State<Arc<Api>>, Path(id): Path<String>, body: Bytes) -> Response {
    let Some(backups) = &api.backup else {
        return unavailable();
    };
    let token = serde_json::from_slice::<Erase>(&body)
        .ok()
        .filter(|erase| backup::valid_id(&erase.token))
        .and_then(|erase| hex::decode(erase.token).ok())
        .and_then(|bytes| <[u8; 32]>::try_from(bytes).ok());
    let (true, Some(token)) = (backup::valid_id(&id), token) else {
        return fail(StatusCode::BAD_REQUEST, "Invalid erase request");
    };
    match backups.store.erase(&id, &token).await {
        Ok(()) => Json(json!({"erased":true})).into_response(),
        Err(EraseError::Missing) => fail(StatusCode::NOT_FOUND, "No backup here"),
        Err(EraseError::WrongToken) => {
            fail(StatusCode::FORBIDDEN, "Wrong erase token for this slot")
        }
        Err(EraseError::Unavailable) => unavailable(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn new_backup_clients_get_capacity_after_quota_history_turns_over() {
        let mut quota = CopyQuota {
            day: 0,
            stored: lru::LruCache::new(NonZeroUsize::new(8).unwrap()),
        };
        for i in 0..80 {
            let client = Client {
                identity: vec![i, 0],
                prefixes: vec![(vec![i, 1], 16), (vec![i, 2], 64)],
                onion: false,
            };
            assert!(quota.reserve(&client, 100));
            assert!(quota.stored.len() <= 8);
        }
        let fresh = Client {
            identity: vec![80, 0],
            prefixes: vec![(vec![80, 1], 16), (vec![80, 2], 64)],
            onion: false,
        };
        assert!(quota.reserve(&fresh, 100));
        quota.release(&fresh, 100);
        for key in [&fresh.identity, &fresh.prefixes[0].0, &fresh.prefixes[1].0] {
            assert_eq!(quota.stored.peek(key), Some(&0));
        }
    }

    #[test]
    fn a_client_stores_a_bounded_number_of_new_copies_a_day() {
        let mut quota = CopyQuota::default();
        let (one, two) = (vec![1; 32], vec![2; 32]);
        for _ in 0..COPIES_PER_DAY {
            assert!(quota.take(&one, false, 100));
        }
        assert!(!quota.take(&one, false, 100));
        // Another client, and the shared Tor identity, have their own.
        assert!(quota.take(&two, false, 100));
        for _ in 0..SHARED_COPIES_PER_DAY {
            assert!(quota.take(&[3; 32], true, 100));
        }
        assert!(!quota.take(&[3; 32], true, 100));
        // A write that stored nothing new is given back; the next day starts afresh.
        quota.refund(&one, 100);
        assert!(quota.take(&one, false, 100));
        assert!(!quota.take(&one, false, 100));
        assert!(quota.take(&one, false, 100 + 86_400));
        // A refund from yesterday does not free today's quota.
        quota.refund(&one, 100);
        assert_eq!(*quota.stored.peek(&one).unwrap(), 1);
    }

    #[test]
    fn only_a_slot_path_reads_a_backup() {
        let id = "a".repeat(64);
        let request = |path: &str| {
            Request::builder()
                .uri(path)
                .body(Default::default())
                .unwrap()
        };
        assert!(is_path(&request(&format!("/archive/backup/{id}"))));
        assert!(is_path(&request(&format!("/backup/{id}?local"))));
        assert!(!is_path(&request("/archive/backup/info")));
        assert!(!is_path(&request(&format!("/backup/{id}/erase"))));
        assert!(!is_path(&request("/relay/info")));
    }
}
