mod browser;

use super::{
    Dispenser,
    payment::{Asset, Funded, Payment},
    store::Previous,
    supported, work,
};
use crate::{
    config::Config,
    tests::{postgres::Database, support},
    transport::{
        api::{self, Api},
        rpc::now,
    },
};
use alloy::{
    primitives::{B256, U256},
    sol_types::SolEvent,
};
use axum::{
    Router,
    body::{self, Body},
    extract::ConnectInfo,
    http::Request,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use p3_field::PrimeCharacteristicRing;
use seal_core::{
    F,
    hash::digest_word,
    note::{pk, position_id},
    pending::PendingNote,
    statement::scope,
};
use serde_json::{Value, json};
use std::{net::SocketAddr, sync::Arc};
use tower::ServiceExt;

fn config() -> Config {
    let mut config = support::config();
    config.chain_id = 11_155_111;
    config.deployment_block = Some(10);
    config.positions[0].symbol = "USDC".into();
    config.positions[0].decimals = 6;
    config
}

fn fixture(c: &Config, time: u64) -> (String, Value, B256) {
    use crate::domain::abi::SealPool::Transact;
    let p = &c.positions[0];
    let secret = [F::from_u32(7); 8];
    let note = PendingNote {
        asset: position_id(&p.token.into_array(), p.mode_number()),
        shares: if p.mode == "aave" {
            123_456_789_012_345
        } else {
            10_000_000
        },
        recipient_pk: pk(&secret),
        refund_pk: pk(&[F::ONE; 8]),
        rho: [F::ZERO; 7],
    };
    let cm = B256::new(digest_word(&note.commitment()));
    let nf = note.nullifier(&scope(c.chain_id, &c.pool.into_array()), 23);
    let event = Transact {
        nf0: B256::ZERO,
        nf1: B256::ZERO,
        cm0: cm,
        cm1: B256::ZERO,
        cm2: B256::ZERO,
        firstIndex: U256::from(23),
        hint: B256::ZERO,
        memoHash: B256::ZERO,
    }
    .encode_log_data();
    let log = json!({
        "address": c.pool, "blockNumber": "0xc", "blockHash": B256::repeat_byte(0xaa),
        "blockTimestamp": format!("{time:#x}"), "transactionHash": B256::with_last_byte(1),
        "transactionIndex": "0x0", "logIndex": "0x0", "removed": false,
        "topics": event.topics(), "data": event.data,
    });
    let bytes = [
        &[0x10][..],
        &c.chain_id.to_be_bytes(),
        c.pool.as_slice(),
        p.id.as_slice(),
        &note.shares.to_be_bytes(),
        &digest_word(&note.recipient_pk),
        &digest_word(&note.refund_pk),
        &[0; 28],
        &digest_word(&secret),
        cm.as_slice(),
        &(time + 3600).to_be_bytes(),
    ]
    .concat();
    (
        URL_SAFE_NO_PAD.encode(bytes),
        log,
        B256::new(digest_word(&nf)),
    )
}

#[test]
fn only_matching_sepolia_payment_openings() {
    let mut c = config();
    let (code, _, _) = fixture(&c, now());
    assert!(supported(&c) && Payment::decode(&c, &code).is_some());
    let bytes = URL_SAFE_NO_PAD.decode(&code).unwrap();
    assert_eq!(bytes.len(), 241);
    for index in [0, 8, 28, 60, 76, 108, 140, 168, 200, 232] {
        let mut bad = bytes.clone();
        bad[index] ^= 1;
        assert!(Payment::decode(&c, &URL_SAFE_NO_PAD.encode(bad)).is_none());
    }
    assert!(Payment::decode(&c, &code[..321]).is_none());
    assert!(Payment::decode(&c, &format!("{code}AA")).is_none());
    c.chain_id = 1;
    assert!(!supported(&c) && Payment::decode(&c, &code).is_none());
    c.chain_id = 11_155_111;
    c.positions[0].symbol = "ETH".into();
    assert!(!supported(&c) && Payment::decode(&c, &code).is_none());
}

async fn request(router: &Router, route: &str, data: Value, status: u16) -> Value {
    let mut req = Request::builder()
        .method(if data.is_null() { "GET" } else { "POST" })
        .uri(format!("/relay/testnet/{route}"))
        .header("content-type", "application/json")
        .body(Body::from(serde_json::to_vec(&data).unwrap()))
        .unwrap();
    req.extensions_mut()
        .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 1234))));
    let res = router.clone().oneshot(req).await.unwrap();
    assert!(
        res.headers()["cache-control"]
            .to_str()
            .unwrap()
            .contains("no-store")
    );
    let actual = res.status();
    let bytes = body::to_bytes(res.into_body(), 4096).await.unwrap();
    assert_eq!(actual, status, "{}", String::from_utf8_lossy(&bytes));
    serde_json::from_slice(&bytes).unwrap_or(Value::Null)
}

#[tokio::test]
async fn disabled_by_default_even_on_sepolia() {
    let (rpc, _, server) = support::mock().await;
    let db =
        crate::storage::db::lazy_pool("postgresql://x:y@127.0.0.1:1/test?sslmode=require").unwrap();
    let app = api::router(Arc::new(Api::new(config(), rpc, db, [2; 32], [3; 32])));
    request(&app, "status", Value::Null, 404).await;
    for path in ["challenge", "redeem", "donate"] {
        request(&app, path, json!({}), 404).await;
    }
    server.abort();
}

#[tokio::test]
#[ignore = "starts a disposable local PostgreSQL"]
async fn verified_payments_and_receipt_recovery() {
    let db = Database::start();
    let c = config();
    let (rpc, chain, server) = support::mock_for(&c).await;
    let (code, log, nf) = fixture(&c, now());
    let mut api = Api::new(c, rpc.clone(), db.pool(), [1; 32], [2; 32]);
    let service = Dispenser::open(&api).await.unwrap();
    api.dispenser = Some(service.clone());
    let api = Arc::new(api);
    let app = api::router(api.clone());
    let token = "ab".repeat(32);
    let receipt = json!({"token": token});
    let donation = json!({"code": code});
    request(&app, "challenge", receipt.clone(), 409).await;
    request(&app, "donate", donation.clone(), 425).await;
    chain.payment_logs.lock().unwrap().push(log);
    api.history.refresh(&rpc).await.unwrap();
    chain.spent.lock().unwrap().insert(nf);
    request(&app, "donate", donation.clone(), 410).await;
    chain.spent.lock().unwrap().clear();
    request(&app, "donate", donation.clone(), 200).await;
    request(&app, "donate", donation, 409).await;
    assert_eq!(
        request(&app, "status", Value::Null, 200).await["remaining"],
        1
    );
    // A donation from an older deployment has no selection tag. Restarting
    // should make it selectable without reissuing or changing its receipt.
    api.db
        .get()
        .await
        .unwrap()
        .execute("UPDATE seal_dispenser.payments SET asset_tag = NULL", &[])
        .await
        .unwrap();
    let upgraded = Dispenser::open(&api).await.unwrap();
    assert_eq!(
        upgraded
            .store
            .count(now(), true, Some(Asset::Usdc))
            .await
            .unwrap(),
        1
    );
    assert_eq!(
        request(&app, "status?app=true&asset=USDT", Value::Null, 200).await["remaining"],
        0
    );
    request(
        &app,
        "challenge",
        json!({"token": token, "app": true, "asset": "USDT"}),
        409,
    )
    .await;
    request(
        &app,
        "challenge",
        json!({"token": token, "app": true, "asset": "ETH"}),
        400,
    )
    .await;
    request(
        &app,
        "challenge",
        json!({"token": token, "app": true, "asset": "USDC"}),
        200,
    )
    .await;
    let challenge = request(&app, "challenge", receipt.clone(), 200).await;
    assert_eq!(challenge["bits"], work::BITS);
    let invalid = json!({"token": token, "until": challenge["until"], "nonces": vec![0;32]});
    request(&app, "redeem", invalid, 400).await;
    let reply = request(&app, "donate", json!({"invalid":code}), 400).await;
    assert!(!reply.to_string().contains(&code));

    let t = service
        .store
        .next(now(), false, None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(t.nullifier, nf);
    let id = work::receipt(&token).unwrap();
    assert!(
        service
            .store
            .assign(t.commitment, &id, now())
            .await
            .unwrap()
    );
    let restored = request(&app, "challenge", receipt.clone(), 200).await;
    assert_eq!(restored["code"], code);
    // Changing a preference cannot consume a second link for the same receipt.
    let recovered = request(
        &app,
        "challenge",
        json!({"token": token, "app": true, "asset": "USDT"}),
        200,
    )
    .await;
    assert_eq!(recovered["code"], code);
    chain.spent.lock().unwrap().insert(nf);
    request(&app, "challenge", receipt, 410).await;
    assert_eq!(
        chain.broadcasts.load(std::sync::atomic::Ordering::SeqCst),
        0
    );
    server.abort();
}

#[tokio::test]
#[ignore = "starts a disposable local PostgreSQL"]
async fn atomic_assignment_retry_and_restart() {
    let db = Database::start();
    let (rpc, _, server) = support::mock().await;
    let api = Api::new(config(), rpc, db.pool(), [2; 32], [3; 32]);
    let service = Dispenser::open(&api).await.unwrap();
    let s = &service.store;
    assert!(
        super::store::Store::open(
            api.db.clone(),
            &api.config,
            &hkdf::Hkdf::new(None, &[18; 32])
        )
        .await
        .is_err()
    );
    let time = now();
    let mut p = Funded {
        asset: Asset::Usdc,
        commitment: B256::with_last_byte(1),
        nullifier: B256::ZERO,
        expires: time + 1000,
        refund_after: time + 2000,
        source: None,
    };
    let code = "test-only-dispenser-code";
    assert!(s.donate(&p, code, false).await.unwrap());
    let encrypted: Vec<u8> = api
        .db
        .get()
        .await
        .unwrap()
        .query_one("SELECT sealed FROM seal_dispenser.payments", &[])
        .await
        .unwrap()
        .get(0);
    assert!(!encrypted.windows(code.len()).any(|s| s == code.as_bytes()));
    let (a, b) = tokio::join!(
        s.assign(p.commitment, &[5; 32], time),
        s.assign(p.commitment, &[6; 32], time)
    );
    let (a, b) = (a.unwrap(), b.unwrap());
    assert_ne!(a, b);
    let winner = if a { [5; 32] } else { [6; 32] };
    let restarted = Dispenser::open(&api).await.unwrap();
    let Previous::Assigned(ticket) = restarted.store.recover(&winner, time).await.unwrap() else {
        panic!()
    };
    assert_eq!(ticket.code, code);
    p.commitment = B256::with_last_byte(2);
    assert!(s.donate(&p, "second", false).await.unwrap());
    assert!(!s.assign(p.commitment, &winner, time).await.unwrap());
    assert_eq!(s.count(time, false, None).await.unwrap(), 1);
    assert_eq!(s.count(p.expires, false, None).await.unwrap(), 0);
    s.cleanup(p.expires).await.unwrap();
    assert!(matches!(
        s.recover(&winner, time).await.unwrap(),
        Previous::Unavailable
    ));
    assert!(!s.donate(&p, "edited expiry", false).await.unwrap());
    server.abort();
}

#[tokio::test]
#[ignore = "starts a disposable local PostgreSQL"]
async fn the_public_page_never_sees_a_link_kept_for_the_app() {
    let db = Database::start();
    let c = config();
    let (rpc, chain, server) = support::mock_for(&c).await;
    let (code, log, _) = fixture(&c, now());
    chain.payment_logs.lock().unwrap().push(log);
    let mut api = Api::new(c, rpc.clone(), db.pool(), [1; 32], [2; 32]);
    api.history.refresh(&rpc).await.unwrap();
    let service = Dispenser::open(&api).await.unwrap();
    api.dispenser = Some(service.clone());
    let app = api::router(Arc::new(api));
    request(&app, "donate", json!({"code": code, "app": true}), 200).await;

    let remaining = |reply: Value| reply["remaining"].as_i64().unwrap();
    assert_eq!(
        remaining(request(&app, "status", Value::Null, 200).await),
        0
    );
    assert_eq!(
        remaining(request(&app, "status?app=true", Value::Null, 200).await),
        1
    );
    let token = "cd".repeat(32);
    request(&app, "challenge", json!({"token": token}), 409).await;
    request(&app, "challenge", json!({"token": token, "app": true}), 200).await;

    // The app takes its own links first, even when a public one expires sooner.
    let time = now();
    let s = &service.store;
    assert!(s.next(time, false, None).await.unwrap().is_none());
    let public = Funded {
        asset: Asset::Usdt,
        commitment: B256::with_last_byte(9),
        nullifier: B256::ZERO,
        expires: time + 1000,
        refund_after: time + 2000,
        source: None,
    };
    assert!(s.donate(&public, "public", false).await.unwrap());
    assert_eq!(s.count(time, false, Some(Asset::Usdc)).await.unwrap(), 0);
    assert_eq!(s.count(time, true, Some(Asset::Usdc)).await.unwrap(), 1);
    assert_eq!(s.count(time, true, Some(Asset::Usdt)).await.unwrap(), 1);
    let chosen = s
        .next(time, true, Some(Asset::Usdt))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(chosen.code, "public");
    assert!(
        s.next(time, false, Some(Asset::Usdc))
            .await
            .unwrap()
            .is_none()
    );
    let own = s.next(time, true, None).await.unwrap().unwrap();
    assert_eq!(own.code, code);
    assert_eq!(
        s.next(time, false, None).await.unwrap().unwrap().code,
        "public"
    );
    assert!(s.assign(own.commitment, &[7; 32], time).await.unwrap());
    assert_eq!(
        s.next(time, true, None).await.unwrap().unwrap().code,
        "public"
    );
    server.abort();
}

#[tokio::test]
async fn recent_transfers_require_the_first_output_and_a_canonical_block() {
    let c = config();
    let (rpc, chain, server) = support::mock_for(&c).await;
    let (code, mut log, nf) = fixture(&c, now());
    let db =
        crate::storage::db::lazy_pool("postgresql://x:y@127.0.0.1:1/test?sslmode=require").unwrap();
    let api = Api::new(c, rpc.clone(), db, [1; 32], [2; 32]);
    let recent = super::recent::Recent::default();
    let payment = Payment::decode(&api.config, &code).unwrap();
    let time = now() - 100;
    chain.head_at(12, time);
    chain.head_at(100, now());
    let head = rpc.head(&api.config).await.unwrap();
    let mut change = log.clone();
    let mut bytes = crate::crypto::decode(change["data"].as_str().unwrap()).unwrap();
    // A commitment in the change slot is not a link payment.
    bytes[..64].rotate_left(32);
    change["data"] = json!(format!("0x{}", hex::encode(bytes)));
    chain.payment_logs.lock().unwrap().push(change);
    assert!(recent.find(&api, &payment, &head).await.unwrap().is_none());

    // Even a matching event must agree with the canonical header at its height.
    log["blockHash"] = json!(B256::repeat_byte(0xbb));
    chain.payment_logs.lock().unwrap().push(log);
    chain.head_at(101, now());
    let head = rpc.head(&api.config).await.unwrap();
    assert!(recent.find(&api, &payment, &head).await.unwrap().is_none());
    chain.payment_logs.lock().unwrap()[1]["blockHash"] = json!(B256::with_last_byte(12));
    chain.head_at(102, now());
    let head = rpc.head(&api.config).await.unwrap();
    let found = recent.find(&api, &payment, &head).await.unwrap().unwrap();
    assert_eq!(found.nullifier, nf);
    assert_eq!(found.refund_after, time + seal_core::pending::REFUND_DELAY);
    assert_eq!(found.source.unwrap().number, 12);
    assert!(api.history.status().unwrap()["through"].is_null());
    chain.head_at(600, now());
    let head = rpc.head(&api.config).await.unwrap();
    assert!(recent.find(&api, &payment, &head).await.unwrap().is_none());
    server.abort();
}

#[tokio::test]
#[ignore = "starts a disposable local PostgreSQL"]
async fn fresh_link_survives_restart_but_never_serves_a_replaced_block() {
    let db = Database::start();
    let c = config();
    let (rpc, chain, server) = support::mock_for(&c).await;
    let (code, log, nf) = fixture(&c, now());
    let mut api = Api::new(c.clone(), rpc.clone(), db.pool(), [1; 32], [2; 32]);
    api.dispenser = Some(Dispenser::open(&api).await.unwrap());
    let app = api::router(Arc::new(api));
    let donation = json!({"code": code, "app": true});
    request(&app, "donate", donation.clone(), 425).await;
    chain.payment_logs.lock().unwrap().push(log);
    chain.head_at(101, now());
    chain.spent.lock().unwrap().insert(nf);
    request(&app, "donate", donation.clone(), 410).await;
    chain.spent.lock().unwrap().clear();
    request(&app, "donate", donation.clone(), 200).await;
    request(&app, "donate", donation, 409).await;
    assert_eq!(
        request(&app, "status", Value::Null, 200).await["remaining"],
        0
    );
    assert_eq!(
        request(&app, "status?app=true&asset=USDC", Value::Null, 200).await["remaining"],
        1
    );
    drop(app);

    // Neither the recent cache nor the finalized history is populated on this instance.
    let mut api = Api::new(c, rpc, db.pool(), [1; 32], [2; 32]);
    let service = Dispenser::open(&api).await.unwrap();
    api.dispenser = Some(service.clone());
    let app = api::router(Arc::new(api));
    let ticket = service
        .store
        .next(now(), true, None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(ticket.source.unwrap().number, 12);
    let token = "db".repeat(32);
    let receipt = json!({"token":token, "app":true});
    let id = work::receipt(&token).unwrap();
    assert!(
        service
            .store
            .assign(ticket.commitment, &id, now())
            .await
            .unwrap()
    );
    let restored = request(&app, "challenge", receipt.clone(), 200).await;
    assert_eq!(restored["code"], code);

    chain.head_at(12, now() - 1);
    chain.head_at(102, now());
    let refused = request(&app, "challenge", receipt, 410).await;
    assert!(!refused.to_string().contains(&code));
    assert!(matches!(
        service.store.recover(&id, now()).await.unwrap(),
        Previous::Unavailable
    ));
    assert_eq!(
        chain.broadcasts.load(std::sync::atomic::Ordering::SeqCst),
        0
    );
    server.abort();
}
