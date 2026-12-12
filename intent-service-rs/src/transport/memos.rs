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
/// provisional for an hour. Writes carry admission work.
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
    match store
        .put(hash, &body, api.history.memo_block(&hash), now())
        .await
    {
        Ok(stored) => {
            direct::log("memo received", json!({"backed":stored.backed}));
            Json(stored).into_response()
        }
        Err(_) => fail(
            StatusCode::SERVICE_UNAVAILABLE,
            "The memo could not be stored. Retry, or send the payment file.",
        ),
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
