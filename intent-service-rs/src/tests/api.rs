use super::super::{
    domain::quote::{NO_TIMEOUT_DEADLINE, Quote},
    transport::{admission::AdmissionError, api, rpc},
};
use super::support::*;
use alloy::primitives::{Address, U256};
use axum::{
    body::{self, Body},
    extract::ConnectInfo,
    http::{HeaderMap, Request, StatusCode},
    response::IntoResponse,
};
use deadpool_postgres::{Manager, Pool};
use serde_json::{Value, json};
use std::{net::SocketAddr, sync::Arc};
use tower::ServiceExt;

#[tokio::test]
async fn execution_failures_preserve_terminal_statuses_and_redact_temporary_errors() {
    for (error, expected_status, expected_code) in [
        (
            AdmissionError::Invalid.into(),
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid_intent",
        ),
        (
            AdmissionError::Conflict.into(),
            StatusCode::CONFLICT,
            "submission_conflict",
        ),
        (
            AdmissionError::InputsReserved.into(),
            StatusCode::CONFLICT,
            "inputs_reserved",
        ),
        (
            anyhow::anyhow!("provider error with private URL and credentials"),
            StatusCode::SERVICE_UNAVAILABLE,
            "admission_unavailable",
        ),
    ] {
        let response = AdmissionError::from_execution(error).into_response();
        assert_eq!(response.status(), expected_status);
        assert_eq!(
            response.headers().contains_key("retry-after"),
            expected_status == StatusCode::SERVICE_UNAVAILABLE
        );
        let body = body::to_bytes(response.into_body(), 1024).await.unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&body).unwrap(),
            json!({"error": expected_code})
        );
    }
}

#[tokio::test]
async fn quotes_bind_all_terms_and_their_submissions_check_against_them() {
    let c = config();
    let (rpc, _, server) = mock().await;
    let deployment = crate::domain::relay::Deployment {
        chain_id: c.chain_id,
        pool: c.pool,
        relayer: c.executor,
        convert_adapter: None,
    };
    for op in ["transfer", "withdraw", "consolidate"] {
        let mut q = Quote::issue(&c, &rpc, &QUOTE_KEY, op, position())
            .await
            .unwrap();
        q.authenticate(&c, &QUOTE_KEY).unwrap();
        // A private fee is a note paid to a fresh precommitment of the fee key; a withdrawal pays
        // in public.
        assert_eq!(q.fee_note.is_some(), op != "withdraw");
        if let Some(note) = &q.fee_note {
            assert_eq!(note.pre, fee_key().pre(&q.id));
        }
        let mut bad = q.clone();
        bad.fee = (q.fee.parse::<u128>().unwrap() + 1).to_string();
        assert!(bad.authenticate(&c, &QUOTE_KEY).is_err());
        bad = q.clone();
        bad.submission_key = format!("0x{}", "01".repeat(1216));
        assert!(bad.authenticate(&c, &QUOTE_KEY).is_err());
        // The submission a wallet builds for it passes the relayer's checks; one for another
        // relayer does not.
        let recipient = if op == "withdraw" {
            Address::with_last_byte(0xb0)
        } else {
            Address::ZERO
        };
        let plain = super::relay_wire::submission(&q.id, &q, c.executor, recipient);
        let frame = plain.frame();
        let unframed = crate::domain::relay::unframe(&frame).unwrap();
        crate::domain::relay::check(&unframed, &deployment, false).unwrap();
        let other = super::relay_wire::submission(&q.id, &q, Address::with_last_byte(9), recipient);
        let frame = other.frame();
        let unframed = crate::domain::relay::unframe(&frame).unwrap();
        assert!(crate::domain::relay::check(&unframed, &deployment, false).is_err());
        q.deadline = (rpc::now() - 1).to_string();
        authenticate(&mut q);
        assert!(q.authenticate(&c, &QUOTE_KEY).is_err());
    }
    server.abort();
}

#[tokio::test]
async fn discovery_lists_what_the_wire_contract_names() {
    let c = config();
    let (rpc, _, server) = mock_for(&c).await;
    let manager = Manager::new(
        "host=127.0.0.1 user=unused".parse().unwrap(),
        tokio_postgres::NoTls,
    );
    let app = api::router(Arc::new(api::Api::new(
        c.clone(),
        rpc,
        Pool::builder(manager).build().unwrap(),
        [7; 32],
        [8; 32],
    )));
    let response = app
        .oneshot(
            Request::builder()
                .uri("/relay/info")
                .header("origin", "https://app.sealpool.app")
                .extension(ConnectInfo("127.0.0.1:1234".parse::<SocketAddr>().unwrap()))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = body::to_bytes(response.into_body(), 65536).await.unwrap();
    let info: Value = serde_json::from_slice(&body).unwrap();
    // Exactly the fields of `info.json`, besides the optional `pricing`.
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../scripts/tests/fixtures/relayer-wire/hash-based/info.json"
    ))
    .unwrap();
    let keys = |value: &Value| {
        value
            .as_object()
            .unwrap()
            .keys()
            .filter(|key| *key != "pricing")
            .cloned()
            .collect::<Vec<_>>()
    };
    assert_eq!(keys(&info), keys(&fixture["body"]));
    assert_eq!(info["stack"], "hash-based");
    assert_eq!(info["relayer"], json!(c.executor));
    assert_eq!(info["positions"][0]["id"], json!(position()));
    assert_eq!(
        info["operations"],
        json!(c.action_gas.keys().collect::<Vec<_>>())
    );
    assert_eq!(info["pool"], json!(c.pool));
    // No root keeper: nothing about roots to discover.
    assert!(info.get("roots").is_none());
    server.abort();
}

fn offline_pool() -> Pool {
    let manager = Manager::new(
        "host=127.0.0.1 user=unused".parse().unwrap(),
        tokio_postgres::NoTls,
    );
    Pool::builder(manager).build().unwrap()
}

#[tokio::test]
async fn any_origin_is_served_with_wildcard_cors_and_no_credentials_and_limits_still_apply() {
    let (rpc, _, server) = mock().await;
    let c = config();
    let app = api::router(Arc::new(api::Api::new(
        c,
        rpc,
        offline_pool(),
        [7; 32],
        [8; 32],
    )));
    let request = |path: &str, origin: &str| {
        Request::builder()
            .uri(path)
            .header("origin", origin)
            .extension(ConnectInfo("127.0.0.1:1234".parse::<SocketAddr>().unwrap()))
            .body(Body::empty())
            .unwrap()
    };
    for origin in [
        "https://app.sealpool.app",
        "https://evil.example",
        "http://mirror2u5bpdqr7nkbezxnwcmh5p5s64cnohmn2gerzwxgb5frsbhyd.onion",
        "https://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi.ipfs.dweb.link",
        "null",
    ] {
        let answer = app
            .clone()
            .oneshot(request("/relay/info", origin))
            .await
            .unwrap();
        assert_eq!(answer.status(), StatusCode::OK, "{origin}");
        assert_eq!(answer.headers()["access-control-allow-origin"], "*");
        assert!(
            !answer
                .headers()
                .contains_key("access-control-allow-credentials")
        );
        assert_eq!(answer.headers()["cache-control"], "no-store");
        assert_eq!(
            answer.headers()["cross-origin-resource-policy"],
            "same-origin"
        );
    }
    let preflight = Request::builder()
        .method("OPTIONS")
        .uri("/relay/submit")
        .header("origin", "https://any.example")
        .header("access-control-request-method", "POST")
        .header("access-control-request-headers", "content-type,x-seal-work")
        .extension(ConnectInfo("127.0.0.1:1234".parse::<SocketAddr>().unwrap()))
        .body(Body::empty())
        .unwrap();
    let allowed = app.clone().oneshot(preflight).await.unwrap();
    assert_eq!(allowed.status(), StatusCode::NO_CONTENT);
    assert_eq!(allowed.headers()["access-control-allow-origin"], "*");
    assert_eq!(
        allowed.headers()["access-control-allow-headers"],
        "content-type, x-seal-work"
    );
    assert_eq!(
        allowed.headers()["access-control-allow-methods"],
        "GET, POST, PUT, OPTIONS"
    );
    // A browser wallet stores a payment's memo (`PUT /memos/{hash}`) before it sends the payment.
    let memo = Request::builder()
        .method("OPTIONS")
        .uri(format!("/memos/0x{}", "ab".repeat(32)))
        .header("origin", "https://any.example")
        .header("access-control-request-method", "PUT")
        .header("access-control-request-headers", "content-type,x-seal-work")
        .extension(ConnectInfo("127.0.0.1:1234".parse::<SocketAddr>().unwrap()))
        .body(Body::empty())
        .unwrap();
    let memo = app.clone().oneshot(memo).await.unwrap();
    assert_eq!(memo.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        memo.headers()["access-control-allow-methods"],
        "GET, POST, PUT, OPTIONS"
    );
    assert_eq!(
        memo.headers()["access-control-allow-headers"],
        "content-type, x-seal-work"
    );
    assert_eq!(
        allowed.headers()["access-control-expose-headers"],
        "Retry-After"
    );
    assert!(
        !allowed
            .headers()
            .contains_key("access-control-allow-credentials")
    );
    assert_eq!(allowed.headers()["cache-control"], "no-store");
    assert_eq!(
        app.clone()
            .oneshot(request("/relay/jobs", "https://app.sealpool.app"))
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    let req = Request::builder()
        .method("POST")
        .uri("/relay/submit")
        .header("content-type", "application/json")
        .extension(ConnectInfo("127.0.0.1:1234".parse::<SocketAddr>().unwrap()))
        .body(Body::from("{}"))
        .unwrap();
    assert_eq!(
        app.clone().oneshot(req).await.unwrap().status(),
        StatusCode::PRECONDITION_REQUIRED
    );
    for _ in 0..180 {
        let _ = app
            .clone()
            .oneshot(request("/healthz", "https://app.sealpool.app"))
            .await
            .unwrap();
    }
    assert_eq!(
        app.oneshot(request("/healthz", "https://app.sealpool.app"))
            .await
            .unwrap()
            .status(),
        StatusCode::TOO_MANY_REQUESTS
    );
    server.abort();
}

/// POSTs `body` to `path` from one client, without work or with the given stamp.
pub(super) fn post(path: &str, body: &str, work: Option<&str>) -> Request<Body> {
    let mut request = Request::builder()
        .method("POST")
        .uri(path)
        .header("content-type", "application/json")
        .header("origin", "https://mirror.example")
        .extension(ConnectInfo("192.0.2.7:1234".parse::<SocketAddr>().unwrap()));
    if let Some(work) = work {
        request = request.header("x-seal-work", work);
    }
    request.body(Body::from(body.to_owned())).unwrap()
}

pub(super) async fn json_body(response: axum::response::Response) -> Value {
    serde_json::from_slice(&body::to_bytes(response.into_body(), 65536).await.unwrap()).unwrap()
}

#[tokio::test]
async fn book_admission_preserves_invalid_work_and_spends_a_valid_write_once() {
    let (rpc, _, server) = mock().await;
    let mut c = config();
    c.intent_adapter = Some(
        "0x00000000000000000000000000000000000000ad"
            .parse()
            .unwrap(),
    );
    // Enough work that a stamp for one request never passes for another by chance.
    c.work_difficulty = 16;
    let app = api::router(Arc::new(api::Api::new(
        c,
        rpc,
        offline_pool(),
        [7; 32],
        [8; 32],
    )));
    let body = r#"{"not":"an intent"}"#;
    let challenge = app
        .clone()
        .oneshot(post("/relay/intents", body, None))
        .await
        .unwrap();
    assert_eq!(challenge.status(), StatusCode::PRECONDITION_REQUIRED);
    let challenge = json_body(challenge).await;
    let work = solve_work(&challenge, "/relay/intents", body.as_bytes());
    // Work for another path or body is no work at all.
    for (path, other, expected) in [
        ("/relay/quote", body, StatusCode::BAD_REQUEST),
        ("/relay/intents", "{}", StatusCode::PRECONDITION_REQUIRED),
    ] {
        let refused = app
            .clone()
            .oneshot(post(path, other, Some(&work)))
            .await
            .unwrap();
        assert_eq!(refused.status(), expected, "{path}");
    }
    let admitted = app
        .clone()
        .oneshot(post("/relay/intents", body, Some(&work)))
        .await
        .unwrap();
    assert_eq!(admitted.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let replay = app
        .clone()
        .oneshot(post("/relay/intents", body, Some(&work)))
        .await
        .unwrap();
    assert_eq!(replay.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let path = "/relay/intents/cancel";
    let cancel = json!({"id":format!("0x{}", "01".repeat(32))}).to_string();
    let work = solve_work(&challenge, path, cancel.as_bytes());
    // This request passes local checks and reaches the fixture's offline book database.
    assert_eq!(
        app.clone()
            .oneshot(post(path, &cancel, Some(&work)))
            .await
            .unwrap()
            .status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
    assert_eq!(
        app.oneshot(post(path, &cancel, Some(&work)))
            .await
            .unwrap()
            .status(),
        StatusCode::PRECONDITION_REQUIRED
    );
    server.abort();
}
#[tokio::test]
async fn client_buckets_do_not_survive_restarting_with_the_same_admission_key() {
    let (rpc, _, server) = mock().await;
    let api = || api::Api::new(config(), rpc.clone(), offline_pool(), [7; 32], [8; 32]);
    let first = api();
    let restarted = api();
    let key = |api: &api::Api| {
        api::client_identity(api, "192.0.2.1:1234".parse().unwrap(), &HeaderMap::new()).unwrap()
    };
    assert_eq!(key(&first), key(&first));
    assert_ne!(key(&first), key(&restarted));
    server.abort();
}

#[tokio::test]
async fn client_identity_trusts_forwarded_addresses_only_from_trusted_proxies() {
    let (rpc, _, server) = mock().await;
    let mut c = config();
    c.trusted_proxies = vec!["10.0.0.1".parse().unwrap()];
    let api = Arc::new(api::Api::new(c, rpc, offline_pool(), [7; 32], [8; 32]));
    let headers = HeaderMap::new();
    let identity = |peer: &str, headers: &HeaderMap| {
        api::client_identity(&api, peer.parse().unwrap(), headers)
    };
    assert_eq!(
        identity("192.0.2.1:1234", &headers).unwrap(),
        identity("[::ffff:192.0.2.1]:1234", &headers).unwrap()
    );
    assert_eq!(
        identity("[2001:db8::1]:1234", &headers).unwrap(),
        identity("[2001:db8::abcd]:1234", &headers).unwrap()
    );
    let mut forged = HeaderMap::new();
    forged.insert("x-real-ip", "192.0.2.2".parse().unwrap());
    assert_eq!(
        identity("192.0.2.1:1234", &headers).unwrap(),
        identity("192.0.2.1:1234", &forged).unwrap()
    );
    assert_eq!(
        identity("10.0.0.1:1234", &forged).unwrap(),
        identity("192.0.2.2:1234", &headers).unwrap()
    );
    assert!(identity("10.0.0.1:1234", &headers).is_err());
    forged.append("x-real-ip", "192.0.2.3".parse().unwrap());
    assert!(identity("10.0.0.1:1234", &forged).is_err());
    server.abort();
}

#[tokio::test]
async fn relayed_quotes_require_an_inclusion_window_and_never_last_forever() {
    let c = config();
    let (rpc, _, server) = mock().await;
    let priced = Quote::issue(&c, &rpc, &[7; 32], "transfer", position())
        .await
        .unwrap();
    let mut q = priced.lasting(&fee_key(), 600, &[7; 32]).unwrap();
    q.authenticate_for_signing(&c, &[7; 32]).unwrap();
    let before = rpc::now();
    assert!(q.deadline.parse::<u64>().unwrap() >= before + 599);
    // Zero once meant a quote that never expires; it, and anything past ten minutes, is refused.
    for seconds in [0, 12, 23, 601, 1800, 31_536_000] {
        assert!(
            priced.lasting(&fee_key(), seconds, &[7; 32]).is_err(),
            "{seconds}"
        );
    }
    q.deadline = (rpc::now() + 60).to_string();
    assert!(
        q.authenticate(&c, &[7; 32]).is_err(),
        "Timeout is covered by the quote signature"
    );
    // A quote signed with no expiry backs no new transaction.
    let mut unbounded = q.clone();
    unbounded.deadline = NO_TIMEOUT_DEADLINE.to_string();
    authenticate(&mut unbounded);
    assert!(unbounded.authenticate_for_signing(&c, &[7; 32]).is_err());
    server.abort();
}

/// The quote endpoint refuses a timeout of zero or above ten minutes before pricing anything.
#[tokio::test]
async fn the_quote_endpoint_refuses_unbounded_timeouts() {
    let (direct, c, rpc, _, tasks, root) =
        crate::runtime::direct::tests::service_fixture(config()).await;
    let fee_position = position();
    let mut api = api::Api::new(c, rpc, offline_pool(), [7; 32], [8; 32]);
    api.direct = Some(direct);
    let app = api::router(Arc::new(api));
    // Each from its own client, so no cooldown answers first.
    let request = |body: &str, work: Option<&str>, client: u8| {
        let mut request = Request::builder()
            .method("POST")
            .uri("/relay/quote")
            .header("content-type", "application/json")
            .extension(ConnectInfo(
                format!("192.0.2.{client}:1234")
                    .parse::<SocketAddr>()
                    .unwrap(),
            ));
        if let Some(work) = work {
            request = request.header("x-seal-work", work);
        }
        request.body(Body::from(body.to_owned())).unwrap()
    };
    for (client, seconds) in [(20u8, 0u64), (21, 601)] {
        let body = format!(
            r#"{{"operation":"transfer","feePosition":"{fee_position}","timeoutSeconds":{seconds}}}"#
        );
        let answer = app
            .clone()
            .oneshot(request(&body, None, client))
            .await
            .unwrap();
        assert_eq!(answer.status(), StatusCode::BAD_REQUEST, "{seconds}");
    }
    for task in tasks {
        task.abort();
    }
    std::fs::remove_dir_all(root).unwrap();
}

/// A batch quote request answers every tier at every window in one response, each slot a quote
/// of its own; it names no tier or wait, and one that does is refused.
#[tokio::test]
async fn the_quote_endpoint_answers_every_batch_slot_at_once() {
    use crate::batch;
    let mut c = config();
    c.batch_settlement = Some(Address::repeat_byte(9));
    let (rpc, _chain, server) = mock_for(&c).await;
    let statuses = batch::Statuses::default();
    let mut api = api::Api::new(c.clone(), rpc.clone(), offline_pool(), [7; 32], [8; 32]);
    api.fee_key = Some(fee_key());
    api.batch = Some(Arc::new(batch::Route {
        statuses: statuses.clone(),
        admission: batch::admission::Admission::new(
            c.clone(),
            rpc,
            [7; 32],
            submission_keys(),
            fee_key(),
            batch::store::Store::memory(),
            statuses,
        ),
        report: batch::engine::Report::default(),
        signer: None,
    }));
    let app = api::router(Arc::new(api));
    let fee_position = position();
    // Each from its own client, so no cooldown answers first.
    let ask = async |body: String, client: u8| {
        let request = |work: Option<&str>| {
            let mut request = Request::builder()
                .method("POST")
                .uri("/relay/quote")
                .header("content-type", "application/json")
                .extension(ConnectInfo(
                    format!("192.0.2.{client}:1234")
                        .parse::<SocketAddr>()
                        .unwrap(),
                ));
            if let Some(work) = work {
                request = request.header("x-seal-work", work);
            }
            request.body(Body::from(body.clone())).unwrap()
        };
        let first = app.clone().oneshot(request(None)).await.unwrap();
        if first.status() != StatusCode::PRECONDITION_REQUIRED {
            return (first.status(), json_body(first).await);
        }
        let challenge = json_body(first).await;
        let work = solve_work(&challenge, "/relay/quote", body.as_bytes());
        let answer = app.clone().oneshot(request(Some(&work))).await.unwrap();
        (answer.status(), json_body(answer).await)
    };
    let (status, answer) = ask(
        format!(r#"{{"operation":"transfer","feePosition":"{fee_position}","route":"batch"}}"#),
        30,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(answer.as_object().unwrap().len(), 1, "{answer}");
    let quotes: Vec<crate::domain::relay::BatchQuote> =
        serde_json::from_value(answer["quotes"].clone()).unwrap();
    let windows = batch::windows(&c);
    assert_eq!(windows, [3600, 14400, 43200]);
    let mut slots = Vec::new();
    for slot in &quotes {
        slot.quote.authenticate(&c, &[7; 32]).unwrap();
        slots.push((slot.quote.tier.unwrap(), slot.window));
    }
    let expected = crate::domain::relay::BATCH_TIERS
        .into_iter()
        .flat_map(|tier| windows.iter().map(move |&window| (tier, window)))
        .collect::<Vec<_>>();
    assert_eq!(slots, expected);
    // The direct quote a review asks beside it is admitted at once; a second batch request waits
    // out its own cooldown.
    let (status, answer) = ask(
        format!(r#"{{"operation":"transfer","feePosition":"{fee_position}"}}"#),
        30,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    let (status, _) = ask(
        format!(r#"{{"operation":"transfer","feePosition":"{fee_position}","route":"batch"}}"#),
        30,
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    for (client, body) in [
        (
            31u8,
            format!(
                r#"{{"operation":"transfer","feePosition":"{fee_position}","route":"batch","timeoutSeconds":3600}}"#
            ),
        ),
        (
            32,
            format!(
                r#"{{"operation":"transfer","feePosition":"{fee_position}","route":"batch","tier":4}}"#
            ),
        ),
        (
            33,
            format!(r#"{{"operation":"transfer","feePosition":"{fee_position}","tier":4}}"#),
        ),
    ] {
        let (status, answer) = ask(body.clone(), client).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}: {answer}");
    }
    server.abort();
}

/// Quotes are signed by a key the executor certifies, and an accepted submission returns a
/// receipt over its exact body: together, evidence that this executor accepted the action.
#[tokio::test]
async fn quotes_and_acceptance_receipts_are_signed_by_the_certified_quote_signer() {
    use crate::domain::quote::signing;
    use alloy::{primitives::keccak256, signers::local::Secp256k1Signer, sol_types::SolStruct};
    let (direct, c, rpc, _, tasks, root) =
        crate::runtime::direct::tests::service_fixture(config()).await;
    let executor = Secp256k1Signer::random();
    let quote_signer = signing::signer(&[7; 32]).unwrap().address();
    // A new quote carries a 65-byte signature by the quote signer; any change breaks it.
    let q = Quote::issue(&c, &rpc, &[7; 32], "transfer", position())
        .await
        .unwrap();
    assert_eq!(q.signature.len(), 132);
    let digest = signing::quote_digest(&q.signing_bytes().unwrap());
    assert_eq!(
        signing::recover(&q.signature, digest).unwrap(),
        quote_signer
    );
    q.authenticate(&c, &[7; 32]).unwrap();
    assert!(
        q.authenticate(&c, &[8; 32]).is_err(),
        "another relayer's key"
    );
    let mut changed = q.clone();
    changed.fee = (q.fee.parse::<u128>().unwrap() + 1).to_string();
    assert!(changed.authenticate(&c, &[7; 32]).is_err());
    // An HMAC tag of the quote key is not a signature.
    let mut tagged = q.clone();
    tagged.signature.clear();
    tagged.signature = crate::crypto::mac(&[7; 32], &serde_json::to_vec(&tagged).unwrap());
    assert!(tagged.authenticate(&c, &[7; 32]).is_err());
    // The executor's certificate names the signer, and only that pair.
    let certificate = signing::certificate(&executor, quote_signer).unwrap();
    assert!(signing::certifies(
        executor.address(),
        quote_signer,
        &certificate
    ));
    assert!(!signing::certifies(c.pool, quote_signer, &certificate));
    assert!(!signing::certifies(
        executor.address(),
        c.pool,
        &certificate
    ));

    let config = c.clone();
    let mut api = api::Api::new(c, rpc.clone(), offline_pool(), [7; 32], [8; 32]);
    api.direct = Some(direct);
    api.quote_certificate = Some(certificate.clone());
    let app = api::router(Arc::new(api));
    let info = json_body(
        app.clone()
            .oneshot(
                Request::get("/relay/info")
                    .extension(ConnectInfo("127.0.0.1:1234".parse::<SocketAddr>().unwrap()))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(
        info["quoteSigner"],
        json!({"address":quote_signer,"certificate":certificate,"scheme":"eip712"})
    );
    let input = direct_fixture(&config, &rpc).await;
    let body = serde_json::to_string(&input.enqueue).unwrap();
    let challenge = json_body(
        app.clone()
            .oneshot(post("/relay/submit", &body, None))
            .await
            .unwrap(),
    )
    .await;
    let work = solve_work(&challenge, "/relay/submit", body.as_bytes());
    let accepted = app
        .clone()
        .oneshot(post("/relay/submit", &body, Some(&work)))
        .await
        .unwrap();
    assert_eq!(accepted.status(), StatusCode::ACCEPTED);
    let answer = json_body(accepted).await;
    let receipt = &answer["receipt"];
    let quoted = keccak256(input.enqueue.quote.signing_bytes().unwrap());
    assert_eq!(receipt["quote"], json!(quoted));
    assert_eq!(receipt["request"], json!(keccak256(body.as_bytes())));
    let digest = signing::Acceptance {
        quote: quoted,
        request: keccak256(body.as_bytes()),
        acceptedAt: U256::from(receipt["acceptedAt"].as_u64().unwrap()),
    }
    .eip712_signing_hash(&signing::domain());
    assert_eq!(
        signing::recover(receipt["signature"].as_str().unwrap(), digest).unwrap(),
        quote_signer
    );
    for task in tasks {
        task.abort();
    }
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn direct_mode_spends_admission_work_once_and_keeps_the_per_client_cooldown() {
    let (direct, c, rpc, _, tasks, root) =
        crate::runtime::direct::tests::service_fixture(config()).await;
    let valid = transfer_payload(&c, &rpc).await.to_string();
    let mut api = api::Api::new(c, rpc, offline_pool(), [7; 32], [8; 32]);
    api.direct = Some(direct);
    let app = api::router(Arc::new(api));
    let challenge = json_body(
        app.clone()
            .oneshot(post("/relay/submit", "{}", None))
            .await
            .unwrap(),
    )
    .await;
    let work = solve_work(&challenge, "/relay/submit", b"{}");
    let admitted = app
        .clone()
        .oneshot(post("/relay/submit", "{}", Some(&work)))
        .await
        .unwrap();
    assert_eq!(admitted.status(), StatusCode::UNPROCESSABLE_ENTITY);
    // A structurally invalid request leaves both its work and the client's cooldown untouched.
    assert_eq!(
        app.clone()
            .oneshot(post("/relay/submit", "{}", Some(&work)))
            .await
            .unwrap()
            .status(),
        StatusCode::UNPROCESSABLE_ENTITY
    );
    let valid_work = solve_work(&challenge, "/relay/submit", valid.as_bytes());
    let accepted = app
        .clone()
        .oneshot(post("/relay/submit", &valid, Some(&valid_work)))
        .await
        .unwrap();
    assert_eq!(accepted.status(), StatusCode::ACCEPTED);
    let replay = app
        .clone()
        .oneshot(post("/relay/submit", &valid, Some(&valid_work)))
        .await
        .unwrap();
    assert_eq!(replay.status(), StatusCode::PRECONDITION_REQUIRED);
    let fresh = solve_work(&json_body(replay).await, "/relay/submit", valid.as_bytes());
    let waiting = app
        .clone()
        .oneshot(post("/relay/submit", &valid, Some(&fresh)))
        .await
        .unwrap();
    assert_eq!(waiting.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(waiting.headers()["access-control-allow-origin"], "*");
    for task in tasks {
        task.abort();
    }
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn direct_mode_onion_writes_need_fresh_work_but_no_shared_cooldown() {
    let (direct, mut c, rpc, _, tasks, root) =
        crate::runtime::direct::tests::service_fixture(config()).await;
    c.trusted_proxies = vec!["127.0.0.1".parse().unwrap()];
    let valid = transfer_payload(&c, &rpc).await.to_string();
    let mut api = api::Api::new(c, rpc, offline_pool(), [7; 32], [8; 32]);
    api.direct = Some(direct);
    let onion = api::onion_router(Arc::new(api));
    let from_tor = |work: Option<&str>| {
        let mut request = Request::builder()
            .method("POST")
            .uri("/relay/submit")
            .header("content-type", "application/json")
            .extension(ConnectInfo(
                "127.0.0.1:40000".parse::<SocketAddr>().unwrap(),
            ));
        if let Some(work) = work {
            request = request.header("x-seal-work", work);
        }
        request.body(Body::from(valid.clone())).unwrap()
    };
    let challenge = json_body(onion.clone().oneshot(from_tor(None)).await.unwrap()).await;
    // Two Tor users one after the other: neither waits for the other's cooldown.
    for _ in 0..2 {
        let work = solve_work(&challenge, "/relay/submit", valid.as_bytes());
        let admitted = onion.clone().oneshot(from_tor(Some(&work))).await.unwrap();
        assert_eq!(admitted.status(), StatusCode::ACCEPTED);
        // Each stamp still admits one write.
        let replay = onion.clone().oneshot(from_tor(Some(&work))).await.unwrap();
        assert_eq!(replay.status(), StatusCode::PRECONDITION_REQUIRED);
    }
    for task in tasks {
        task.abort();
    }
    std::fs::remove_dir_all(root).unwrap();
}
