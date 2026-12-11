//! HTTP surface of private RFQ: the maker this relayer hosts (`runtime::maker`).
//!
//! - `GET /relay/rfq/makers`: the hosted maker, its pairs and bounds.
//! - `POST /relay/rfq/quote`: a firm quote, with both notes and the trade hash.
//! - `POST /relay/rfq/accept`: the taker's leg; the maker proves its own and settles.
//! - `GET /relay/rfq/trades/{tradeHash}`: how the trade stands.
//!
//! Writes carry admission work like every other. Without a hosted maker each route answers 503
//! `rfq_unavailable`. Requests to publish listings, use the mailbox or submit a pair answer 410
//! `unsupported_format`, and its envelopes and pair quotes are refused with 400
//! `unsupported_format`.

use super::{
    api::{Api, Client, refuse},
    wire,
};
use crate::{
    domain::{
        relay::WireError,
        rfq::{Accept, Makers, QuoteRequest},
    },
    runtime::{direct::log, maker::Refusal},
};
use alloy::primitives::B256;
use axum::{
    Extension, Json,
    body::Bytes,
    extract::{MatchedPath, Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use std::sync::Arc;

/// The largest quote request.
const MAX_QUOTE_BODY: usize = 1_024;

fn error(status: StatusCode, code: &str, message: &str) -> Response {
    (status, Json(json!({"error": code, "message": message}))).into_response()
}

/// 503 while this relayer hosts no maker.
pub(crate) fn unavailable() -> Response {
    error(
        StatusCode::SERVICE_UNAVAILABLE,
        "rfq_unavailable",
        "This relayer hosts no RFQ maker.",
    )
}

fn refused(refusal: Refusal) -> Response {
    error(
        StatusCode::from_u16(refusal.status).unwrap_or(StatusCode::UNPROCESSABLE_ENTITY),
        refusal.code,
        &refusal.message,
    )
}

/// Unsupported RFQ routes.
pub(crate) async fn gone() -> Response {
    let error = WireError::UnsupportedFormat;
    (
        StatusCode::GONE,
        Json(json!({"error": error.code(), "message": error.message()})),
    )
        .into_response()
}

/// An unsupported RFQ message: an envelope whose JSON carries `$rfqBigInt` values, a listing, or a pair
/// quote by fee position.
fn has_unsupported_fields(body: &[u8]) -> bool {
    let text = String::from_utf8_lossy(body);
    text.contains("$rfqBigInt")
        || serde_json::from_slice::<Value>(body).is_ok_and(|value| {
            ["feePosition", "listing", "envelope", "signature"]
                .iter()
                .any(|field| value.get(field).is_some())
        })
}

pub(crate) async fn makers(State(api): State<Arc<Api>>) -> Response {
    let Some(desk) = api.rfq.get() else {
        return unavailable();
    };
    Json(Makers {
        makers: vec![desk.listing()],
    })
    .into_response()
}

pub(crate) async fn quote(
    State(api): State<Arc<Api>>,
    Extension(client): Extension<Client>,
    path: MatchedPath,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if body.len() > MAX_QUOTE_BODY {
        return error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "invalid_request",
            "Quote request too large.",
        );
    }
    if has_unsupported_fields(&body) {
        return refuse(WireError::UnsupportedFormat);
    }
    let Some(desk) = api.rfq.get() else {
        return unavailable();
    };
    let Ok(request) = wire::parse::<QuoteRequest>(&body, MAX_QUOTE_BODY) else {
        return error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "Invalid quote request.",
        );
    };
    // A quote holds the maker's notes, so it costs work; its cooldown is a quote's, apart from
    // the relayer's own quotes.
    let Some(work) = api.admitted(&headers, path.as_str(), &body) else {
        return api.work_required();
    };
    let request = match desk.quote_request(request) {
        Ok(request) => request,
        Err(refusal) => return refused(refusal),
    };
    if let Some(response) = api.admit_write(&client, work, Some(("quote", Some(b"rfq")))) {
        return response;
    }
    match desk.quote(request).await {
        Ok(quote) => {
            log(
                "rfq quote issued",
                json!({"sellPosition":quote.sell_position,"buyPosition":quote.buy_position,
                    "sellShares":quote.sell_shares,"buyShares":quote.buy_shares}),
            );
            Json(quote).into_response()
        }
        Err(refusal) => refused(refusal),
    }
}

pub(crate) async fn accept(
    State(api): State<Arc<Api>>,
    Extension(client): Extension<Client>,
    path: MatchedPath,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if has_unsupported_fields(&body) {
        return refuse(WireError::UnsupportedFormat);
    }
    let Some(desk) = api.rfq.get() else {
        return unavailable();
    };
    let Ok(accept) = wire::parse::<Accept>(&body, wire::MAX_BODY) else {
        return error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "Invalid acceptance.",
        );
    };
    // Admitted under its quote: one client may accept several quotes, each once.
    let Some(work) = api.admitted(&headers, path.as_str(), &body) else {
        return api.work_required();
    };
    if accept.quote_id.len() != 64
        || !accept
            .quote_id
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    {
        return error(
            StatusCode::NOT_FOUND,
            "unknown_quote",
            "No such quote: it expired or was never issued.",
        );
    }
    if accept.leg.proof.is_empty() || accept.leg.values().is_err() || accept.leg.fee().is_err() {
        return error(
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid_leg",
            "Invalid taker leg.",
        );
    }
    if let Some(response) = api.admit_write(
        &client,
        work,
        Some(("rfq-accept", Some(accept.quote_id.as_bytes()))),
    ) {
        return response;
    }
    match desk.accept(client.identity.clone(), accept).await {
        Ok(trade) => (StatusCode::ACCEPTED, Json(trade)).into_response(),
        Err(refusal) => refused(refusal),
    }
}

pub(crate) async fn trade(State(api): State<Arc<Api>>, Path(hash): Path<String>) -> Response {
    let Some(desk) = api.rfq.get() else {
        return unavailable();
    };
    let Ok(hash) = hash.parse::<B256>() else {
        return error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "A trade hash is 0x and 64 hex digits.",
        );
    };
    match desk.trade_view(hash) {
        Some(trade) => Json(trade).into_response(),
        None => error(
            StatusCode::NOT_FOUND,
            "unknown_trade",
            "This relayer has no such trade.",
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::support;
    use axum::{body::Body, http::Request};
    use tower::ServiceExt;

    fn api() -> Arc<Api> {
        let config = support::config();
        let rpc = crate::transport::rpc::Rpc::at("http://127.0.0.1:1".into()).unwrap();
        let pool =
            crate::storage::db::lazy_pool("postgresql://x:y@127.0.0.1:1/test?sslmode=require")
                .unwrap();
        Arc::new(Api::new(config, rpc, pool, [7; 32], [8; 32]))
    }

    async fn call(api: Arc<Api>, method: &str, path: &str, body: &str) -> (u16, Value) {
        let mut request =
            Request::builder()
                .method(method)
                .uri(path)
                .extension(axum::extract::ConnectInfo(std::net::SocketAddr::from((
                    [192, 0, 2, 7],
                    1,
                ))));
        if method == "POST" {
            request = request.header("content-type", "application/json");
        }
        let response = super::super::api::router(api)
            .oneshot(request.body(Body::from(body.to_owned())).unwrap())
            .await
            .unwrap();
        let status = response.status().as_u16();
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    /// Without a hosted maker every route says so; unsupported routes and messages are
    /// refused whether or not one is hosted.
    #[tokio::test]
    async fn the_routes_answer_without_a_maker_and_refuse_unsupported_formats() {
        let api = api();
        for (method, path, body) in [
            ("GET", "/relay/rfq/makers", ""),
            ("POST", "/relay/rfq/quote", r#"{"sellPosition":"0x01"}"#),
            ("POST", "/relay/rfq/accept", r#"{"quoteId":"q"}"#),
            (
                "GET",
                "/relay/rfq/trades/0x0000000000000000000000000000000000000000000000000000000000000001",
                "",
            ),
        ] {
            let (status, body) = call(api.clone(), method, path, body).await;
            assert_eq!(
                (status, body["error"].as_str()),
                (503, Some("rfq_unavailable")),
                "{path}"
            );
        }
        for (method, path) in [
            ("GET", "/relay/rfq/messages?to=00&after=0"),
            ("POST", "/relay/rfq/messages"),
            ("POST", "/relay/rfq/makers"),
            ("POST", "/relay/rfq/submit"),
        ] {
            let (status, body) = call(api.clone(), method, path, "{}").await;
            assert_eq!(
                (status, body["error"].as_str()),
                (410, Some("unsupported_format")),
                "{method} {path}"
            );
        }
        for body in [
            r#"{"feePosition":"0x01","timeoutSeconds":300}"#,
            r#"{"to":"00","envelope":{"v":{"$rfqBigInt":"1"}}}"#,
        ] {
            let (status, answer) = call(api.clone(), "POST", "/relay/rfq/quote", body).await;
            assert_eq!(
                (status, answer["error"].as_str()),
                (400, Some("unsupported_format"))
            );
        }
    }
}
