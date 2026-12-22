//! `PUT /memos/{memoHash}`, `GET /memos/{memoHash}` and the roots routes of the wire contract
//! (`scripts/tests/fixtures/relayer-wire/hash-based/`).

use std::sync::Arc;

use alloy::primitives::B256;
use axum::{
    Extension, Json,
    body::Bytes,
    extract::{Path, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use serde_json::json;

use super::{
    api::{Api, Client, fail},
    rpc::now,
};
use crate::{
    domain::relay::{MEMO_BYTES, check_memo},
    runtime::direct,
    storage::delivery::{PROVISIONAL_SECONDS, Source},
};

/// A memo upload's body bound: the memo, with room for nothing else.
pub const MAX_BODY: usize = 4096;

fn memo_hash(text: &str) -> Option<B256> {
    (text.len() == 66 && text.starts_with("0x") && text[2..].bytes().all(|b| b.is_ascii_hexdigit()))
        .then(|| text.parse().ok())
        .flatten()
}

fn unavailable() -> Response {
    fail(StatusCode::SERVICE_UNAVAILABLE, "Memo store unavailable")
}

/// `PUT /memos/{memoHash}`: the memo bytes (`application/octet-stream`). Stored when they are a
/// memo's form and hash to `memoHash`; backed at once when an indexed event binds the hash, else
/// provisional for an hour, within the client's own count of unconfirmed uploads. Writes carry
/// admission work.
pub async fn put(
    State(api): State<Arc<Api>>,
    Extension(client): Extension<Client>,
    Path(hash): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(hash) = memo_hash(&hash) else {
        return fail(StatusCode::BAD_REQUEST, "Invalid memo hash");
    };
    let Some(work) = api.admitted(&headers, &format!("/memos/{hash}"), &body) else {
        return api.work_required();
    };
    if body.len() != MEMO_BYTES || check_memo(&body, hash).is_err() {
        return (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({"error":"memo_mismatch",
                "message":"A memo is 1,502 bytes, format 0x02, and hashes (keccak256) to its memoHash."})),
        )
            .into_response();
    }
    if let Some(response) = api.admit_write(&client, work, None) {
        return response;
    }
    let Some(store) = &api.delivery else {
        return unavailable();
    };
    let time = now();
    let source = match api.history.memo_block(&hash) {
        Some(block) => Source::Bound(block),
        None => {
            let bound = |memo: &B256| api.history.memo_block(memo).is_some();
            if let Some(response) =
                api.hold_memo(&client, hash, time + PROVISIONAL_SECONDS, time, bound)
            {
                return response;
            }
            Source::Uploaded
        }
    };
    match store.put(hash, &body, source, time).await {
        Ok(stored) => {
            if stored.backed {
                api.release_memo(&client, &hash);
            }
            if stored.evicted > 0 {
                direct::log("unconfirmed memos evicted", json!({"memos":stored.evicted}));
            }
            direct::log("memo received", json!({"backed":stored.backed}));
            Json(stored).into_response()
        }
        Err(_) => {
            api.release_memo(&client, &hash);
            fail(
                StatusCode::SERVICE_UNAVAILABLE,
                "The memo could not be stored. Retry, or send the payment file.",
            )
        }
    }
}

/// `GET /memos/{memoHash}`: the memo bytes, to anyone.
pub async fn get(State(api): State<Arc<Api>>, Path(hash): Path<String>) -> Response {
    let Some(hash) = memo_hash(&hash) else {
        return fail(StatusCode::BAD_REQUEST, "Invalid memo hash");
    };
    let Some(store) = &api.delivery else {
        return unavailable();
    };
    match store.get(hash, now()).await {
        Ok(Some(memo)) => {
            ([(header::CONTENT_TYPE, "application/octet-stream")], memo).into_response()
        }
        Ok(None) => fail(StatusCode::NOT_FOUND, "Memo not found"),
        Err(_) => unavailable(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::support;

    fn client(name: &str, onion: bool) -> Client {
        Client {
            identity: name.as_bytes().to_vec(),
            prefixes: Vec::new(),
            onion,
        }
    }

    #[tokio::test]
    async fn one_client_cannot_take_the_room_of_unconfirmed_uploads() {
        let (rpc, _chain, server) = support::mock().await;
        let pool =
            crate::storage::db::lazy_pool("postgresql://x:y@127.0.0.1:1/test?sslmode=require")
                .unwrap();
        let api = Api::new(support::config(), rpc, pool, [7; 32], [8; 32]);
        let hash = B256::with_last_byte;
        let none = |_: &B256| false;
        let junk = client("junk", false);
        for n in 0..32 {
            assert!(api.hold_memo(&junk, hash(n), 3_700, 100, none).is_none());
        }
        // Uploading one it holds again is no new memo; a new one is refused (#379).
        assert!(api.hold_memo(&junk, hash(0), 3_700, 100, none).is_none());
        let refused = api.hold_memo(&junk, hash(200), 3_700, 100, none).unwrap();
        assert_eq!(refused.status(), StatusCode::TOO_MANY_REQUESTS);
        // Any other client is not.
        let honest = client("honest", false);
        assert!(
            api.hold_memo(&honest, hash(200), 3_700, 100, none)
                .is_none()
        );
        // A memo an event binds by now, one not stored, and expired ones free the client's room.
        let bound = |memo: &B256| *memo == hash(1);
        assert!(api.hold_memo(&junk, hash(200), 3_700, 100, bound).is_none());
        api.release_memo(&junk, &hash(2));
        assert!(api.hold_memo(&junk, hash(201), 3_700, 100, none).is_none());
        assert!(api.hold_memo(&junk, hash(202), 3_700, 100, none).is_some());
        assert!(
            api.hold_memo(&junk, hash(202), 7_400, 3_700, none)
                .is_none()
        );
        // Onion clients that share one identity share a larger count.
        let onion = client("onion", true);
        for n in 0..=255 {
            assert!(api.hold_memo(&onion, hash(n), 3_700, 100, none).is_none());
        }
        let other = B256::repeat_byte(1);
        assert!(api.hold_memo(&onion, other, 3_700, 100, none).is_some());
        server.abort();
    }
}
