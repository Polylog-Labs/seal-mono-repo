//! Sponsored deposits: the request's digest and signature as the SDK and the adapter compute
//! them, the checks a request passes, the fee rule, and the HTTP routes over a stub chain and a
//! disposable PostgreSQL: a quote, a submission sent from the executor, its status, an exact
//! retry, a second request with one nonce, and rejection of unsupported formats.

use crate::{
    crypto,
    domain::deposit::{self, *},
    runtime::{direct::Direct, worker::Worker},
    storage::{
        deposit_addresses,
        journal::{self, Journal},
        sponsored_deposits::{self as store, Reserved, Scope},
    },
    tests::{postgres::Database, support},
    transport::api,
};
use alloy::{
    primitives::{Address, B256, U256, address, b256},
    signers::{SignerSync, local::Secp256k1Signer},
};
use axum::{
    Router,
    body::{self, Body},
    extract::ConnectInfo,
    http::{Request as HttpRequest, StatusCode},
};
use serde_json::{Value, json};
use std::{env, net::SocketAddr, sync::Arc};
use tower::ServiceExt;

const ADAPTER: Address = address!("5eA1000000000000000000000000000000000dad");
/// USDC's Aave position in the relayer wire vectors.
const POSITION: B256 = b256!("0000000000000000000000015ea1000000000000000000000000000000000101");

/// The SDK's request vector (`depositDigest`, `signDeposit` in
/// `seal-pool/packages/sdk/src/stark/deposit.ts`, computed with ethers).
fn sdk_request() -> Request {
    Request {
        owner: address!("19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A"),
        position: POSITION,
        amount: "100000000".into(),
        precommitment: B256::from_slice(&[1, 2, 3, 4].repeat(8)),
        min_shares: "99000000".into(),
        memo_hash: B256::repeat_byte(0xab),
        hint: B256::repeat_byte(0xcd),
        executor: address!("d8291e50e2e68fb2c70d77ccdc707d291a89f209"),
        max_fee: "250000".into(),
        nonce: "0".into(),
        deadline: "1800000600".into(),
    }
}
const SDK_SIGNATURE: &str = "0x338b5671ef2d870555dfc551fac84617e6cad6238be96dbd2f8f2b90038f22ec4f5bced80695ee0c2062e0f7636e3c0c0bcfc1f86c699537e263fe04384187591c";

/// A configuration that sponsors deposits into `POSITION`, as executor `executor`.
fn sdk_config(executor: Address) -> crate::config::Config {
    let mut config = support::config();
    config.executor = executor;
    config.deposit_adapter = Some(ADAPTER);
    let token = address!("5eA1000000000000000000000000000000000101");
    config.positions.push(crate::config::PoolPosition {
        id: POSITION,
        token,
        mode: "aave".into(),
        symbol: "USDC".into(),
        decimals: 6,
    });
    let mut asset = config.assets.values().next().unwrap().clone();
    asset.underlying = token;
    config.assets.insert(token, asset);
    config
}

#[test]
fn the_digest_and_signature_are_the_sdks_and_the_adapters() {
    let request = sdk_request();
    let config = sdk_config(request.executor);
    let checked = request.checked(&config, 1_800_000_000).unwrap();
    assert_eq!(
        digest(31337, ADAPTER, &checked),
        b256!("030b87f3310d67643b98702a24432f31a00c396b5300d0a5d0a77d12938f53b7")
    );
    let signature = owner_signature(31337, ADAPTER, &checked, SDK_SIGNATURE).unwrap();
    assert_eq!(signature.len(), 65);
    // Another adapter, chain or owner: not the owner's signature.
    assert_eq!(
        owner_signature(31337, Address::repeat_byte(1), &checked, SDK_SIGNATURE),
        Err(Refusal::BadSignature)
    );
    assert_eq!(
        owner_signature(1, ADAPTER, &checked, SDK_SIGNATURE),
        Err(Refusal::BadSignature)
    );
    // The high-s twin of a valid signature, which the adapter refuses, and a bad `v`.
    let bytes = crypto::decode(SDK_SIGNATURE).unwrap();
    let n = U256::from_str_radix(
        "fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141",
        16,
    )
    .unwrap();
    let mut high = bytes.clone();
    high[32..64].copy_from_slice(&(n - U256::from_be_slice(&bytes[32..64])).to_be_bytes::<32>());
    high[64] ^= 1;
    let text = |bytes: &[u8]| format!("0x{}", hex::encode(bytes));
    assert_eq!(
        owner_signature(31337, ADAPTER, &checked, &text(&high)),
        Err(Refusal::BadSignature)
    );
    let mut bad_v = bytes.clone();
    bad_v[64] = 1;
    assert_eq!(
        owner_signature(31337, ADAPTER, &checked, &text(&bad_v)),
        Err(Refusal::BadSignature)
    );
    // A permit is none or 65 bytes.
    assert!(permit_signature("0x").unwrap().is_empty());
    assert_eq!(permit_signature(SDK_SIGNATURE).unwrap().len(), 65);
    assert_eq!(permit_signature("0x1234"), Err(Refusal::BadSignature));
    assert_eq!(permit_signature(""), Err(Refusal::BadSignature));
}

#[test]
fn requests_the_adapter_would_refuse_or_this_relayer_does_not_serve_are_refused() {
    let base = sdk_request();
    let config = sdk_config(base.executor);
    let now = 1_800_000_000;
    assert!(base.checked(&config, now).is_ok());
    let refused = |change: &dyn Fn(&mut Request)| {
        let mut request = base.clone();
        change(&mut request);
        request.checked(&config, now).unwrap_err()
    };
    for (change, refusal) in [
        (
            Box::new(|r: &mut Request| r.amount = "0".into()) as Box<dyn Fn(&mut Request)>,
            Refusal::Invalid,
        ),
        (Box::new(|r| r.amount = "0100".into()), Refusal::Invalid),
        (
            Box::new(|r| r.amount = (U256::from(1) << 128usize).to_string()),
            Refusal::Invalid,
        ),
        (Box::new(|r| r.min_shares = "0".into()), Refusal::Invalid),
        (Box::new(|r| r.precommitment = B256::ZERO), Refusal::Invalid),
        // A limb at the KoalaBear modulus: not canonical.
        (
            Box::new(|r| r.precommitment = B256::left_padding_from(&0x7f00_0001u32.to_be_bytes())),
            Refusal::Invalid,
        ),
        (Box::new(|r| r.max_fee = r.amount.clone()), Refusal::Invalid),
        (Box::new(|r| r.nonce = "0x0".into()), Refusal::Invalid),
        (Box::new(|r| r.owner = Address::ZERO), Refusal::Invalid),
        (
            Box::new(|r| r.position = B256::ZERO),
            Refusal::EthUnsupported,
        ),
        (
            Box::new(|r| r.position = B256::repeat_byte(0xff)),
            Refusal::Invalid,
        ),
        (
            Box::new(|r| r.position = B256::with_last_byte(9)),
            Refusal::UnsupportedPosition,
        ),
        (
            Box::new(|r| r.executor = Address::repeat_byte(3)),
            Refusal::WrongExecutor,
        ),
        (
            Box::new(|r| r.deadline = (1_800_000_000u64 + 10).to_string()),
            Refusal::Deadline,
        ),
        (
            Box::new(|r| r.deadline = (1_800_000_000u64 + 2 * 86_400).to_string()),
            Refusal::Deadline,
        ),
    ] {
        assert_eq!(refused(&*change), refusal);
    }
    // Only documented request fields are accepted.
    let mut wire = serde_json::to_value(&base).unwrap();
    wire["recoveryHash"] = json!(B256::repeat_byte(1));
    assert!(serde_json::from_value::<Request>(wire).is_err());
}

#[test]
fn sepolia_sponsors_registered_deposits_with_reference_prices() {
    let mut config = sdk_config(sdk_request().executor);
    config.chain_id = 11155111;
    config.mode = "test-subsidy".into();
    let token = config.positions.last().unwrap().token;
    let asset = config.assets.get_mut(&token).unwrap();
    asset.symbol = Some("USDC".into());
    asset.test_fee = None;
    assert!(position(&config, POSITION).is_ok());

    config.assets.get_mut(&token).unwrap().symbol = Some("XYZ".into());
    assert!(matches!(
        position(&config, POSITION),
        Err(Refusal::UnsupportedPosition)
    ));
}

/// A head whose next block costs `next_base_fee` plus a tip of 1, signed at twice that base fee
/// plus the tip, as `Rpc::head` builds it.
fn head(next_base_fee: u64) -> crate::transport::rpc::Head {
    crate::transport::rpc::Head {
        number: 1,
        timestamp: 1,
        hash: format!("0x{}", "11".repeat(32)),
        max_fee: U256::from(2 * next_base_fee + 1),
        priority: U256::from(1),
        base_fee: U256::from(next_base_fee),
        next_base_fee: U256::from(next_base_fee),
    }
}

#[tokio::test]
async fn a_quoted_cap_survives_a_gas_rise_up_to_the_signing_price() {
    let (rpc, _chain, server) = support::mock().await;
    let mut config = support::config();
    config.mode = "profitable".into();
    let asset = config.assets.values().next().unwrap().clone();
    let gas = 100_000;
    let quoted = deposit::price(&config, &rpc, &head(100), &asset, gas, "config")
        .await
        .unwrap();
    // Charged now: gas at the next block's price (101), 10% and the 1-wei profit floor on top.
    // Capped at the signing price (201), with the same markup: what the owner signs.
    assert_eq!(quoted.cost_tokens, U256::from(gas * 101));
    assert_eq!(quoted.fee_tokens, U256::from(gas * 101 * 11 / 10 + 1));
    assert_eq!(quoted.cap_tokens, U256::from(gas * 201 * 11 / 10 + 1));
    assert_eq!(
        quoted.network_cost.fee_token_amount,
        Some(quoted.fee_tokens.to_string())
    );
    // The base fee rose 50% before submission. A cap of the old fee alone, as quotes signed
    // before, is refused; the signed cap covers it and charges the fee of the moment.
    let submitted = deposit::price(&config, &rpc, &head(150), &asset, gas, "estimate")
        .await
        .unwrap();
    assert_eq!(
        charge(&config, quoted.fee_tokens, &submitted),
        Err(Refusal::FeeTooLow)
    );
    assert_eq!(
        charge(&config, quoted.cap_tokens, &submitted),
        Ok(submitted.fee_tokens)
    );
    // Past the signing price the relayer could not land the deposit at the quoted cap either.
    let doubled = deposit::price(&config, &rpc, &head(250), &asset, gas, "estimate")
        .await
        .unwrap();
    assert_eq!(
        charge(&config, quoted.cap_tokens, &doubled),
        Err(Refusal::FeeTooLow)
    );
    server.abort();
}

#[test]
fn the_fee_is_the_cap_or_less_and_never_below_cost() {
    let mut profitable = support::config();
    profitable.mode = "profitable".into();
    let mut subsidy = support::config();
    subsidy.mode = "test-subsidy".into();
    let priced = |cost: u64, fee: u64| Priced {
        cost_tokens: U256::from(cost),
        fee_tokens: U256::from(fee),
        cap_tokens: U256::from(fee),
        network_cost: serde_json::from_value(json!({
            "executionWei":"0","l1DataWei":"0","operatorWei":"0","totalWei":"0","blockNumber":1,
            "blockHash":"0x","pricing":"test","priceHeadroomBps":0,"serviceMarkupBps":0,
            "serviceWei":"0","minimumUsdMicros":0,"minimumProfitWei":"0"
        }))
        .unwrap(),
    };
    // Gas fell since the quote: the relayer charges what it charges now.
    assert_eq!(
        charge(&profitable, U256::from(250), &priced(80, 100)),
        Ok(U256::from(100))
    );
    // Gas rose: the cap, as long as it covers the network cost.
    assert_eq!(
        charge(&profitable, U256::from(250), &priced(200, 300)),
        Ok(U256::from(250))
    );
    assert_eq!(
        charge(&profitable, U256::from(250), &priced(251, 300)),
        Err(Refusal::FeeTooLow)
    );
    // A subsidizing relayer pays what the cap does not cover: a testnet's tip can jump a
    // thousandfold between the quote and the submission, as Sepolia's median tip does between
    // about zero and 1 gwei. It still charges no more than the cap.
    assert_eq!(
        charge(&subsidy, U256::from(250), &priced(251_000, 300_000)),
        Ok(U256::from(250))
    );
    assert_eq!(
        charge(&subsidy, U256::from(250), &priced(80, 100)),
        Ok(U256::from(100))
    );
}

#[test]
fn canonical_digests_have_every_limb_below_the_modulus() {
    assert!(canonical(B256::ZERO));
    assert!(canonical(B256::from_slice(
        &0x7f00_0000u32.to_be_bytes().repeat(8)
    )));
    assert!(!canonical(B256::repeat_byte(0xff)));
}

async fn send(app: &Router, request: HttpRequest<Body>) -> (StatusCode, Value) {
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let body = body::to_bytes(response.into_body(), 65_536).await.unwrap();
    (status, serde_json::from_slice(&body).unwrap_or(Value::Null))
}
/// A write with its admission work, from a client address of its own (`peer`).
async fn post(app: &Router, path: &str, body: &Value, peer: u8) -> (StatusCode, Value) {
    let body = serde_json::to_vec(body).unwrap();
    let peer: SocketAddr = format!("198.51.100.{peer}:1234").parse().unwrap();
    let build = |work: Option<&str>| {
        let mut builder = HttpRequest::builder()
            .method("POST")
            .uri(path)
            .header("content-type", "application/json")
            .extension(ConnectInfo(peer));
        if let Some(work) = work {
            builder = builder.header("x-seal-work", work);
        }
        builder.body(Body::from(body.clone())).unwrap()
    };
    let (status, challenge) = send(app, build(None)).await;
    if status != StatusCode::PRECONDITION_REQUIRED {
        return (status, challenge);
    }
    let work = support::solve_work(&challenge, path, &body);
    send(app, build(Some(&work))).await
}
async fn get(app: &Router, path: &str) -> (StatusCode, Value) {
    send(
        app,
        HttpRequest::builder()
            .uri(path)
            .extension(ConnectInfo(
                "203.0.113.9:1234".parse::<SocketAddr>().unwrap(),
            ))
            .body(Body::empty())
            .unwrap(),
    )
    .await
}

#[tokio::test]
async fn the_routes_are_off_without_an_adapter_and_unsupported_requests_are_refused() {
    let (rpc, _chain, server) = support::mock().await;
    let manager = deadpool_postgres::Manager::new(
        "host=127.0.0.1 user=unused".parse().unwrap(),
        tokio_postgres::NoTls,
    );
    let pool = deadpool_postgres::Pool::builder(manager).build().unwrap();
    let app = api::router(Arc::new(api::Api::new(
        support::config(),
        rpc,
        pool,
        [7; 32],
        [8; 32],
    )));
    let (status, off) = post(&app, "/relay/deposits/quote", &json!({}), 1).await;
    assert_eq!(
        (status, off["error"].as_str()),
        (StatusCode::NOT_FOUND, Some("deposits_off"))
    );
    let (status, off) = get(&app, &format!("/relay/deposits/{}", B256::ZERO)).await;
    assert_eq!(
        (status, off["error"].as_str()),
        (StatusCode::NOT_FOUND, Some("deposits_off"))
    );
    // A deposit quote belongs at `/relay/deposits/quote`.
    let (status, refused) = post(
        &app,
        "/relay/quote",
        &json!({"operation": "deposit", "feePosition": support::position()}),
        2,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(refused["error"], "unsupported_format");
    server.abort();
}

#[tokio::test]
#[ignore = "Starts disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
async fn a_signed_deposit_is_quoted_sent_and_reserved_by_its_nonce() {
    let database = Database::start();
    let pool = database.pool();
    pool.get()
        .await
        .unwrap()
        .batch_execute(deposit_addresses::SCHEMA)
        .await
        .unwrap();
    let (rpc, _chain, server) = support::mock().await;
    let executor = Secp256k1Signer::random();
    let owner = Secp256k1Signer::random();
    let mut config = support::config();
    config.executor = executor.address();
    support::enable_test_signing(&mut config);
    config.deposit_adapter = Some(ADAPTER);
    let position = support::position();
    let root = env::temp_dir().join(format!(
        "seal-sponsored-deposits-{}",
        hex::encode(crypto::random_key())
    ));
    journal::private_dir(&root).unwrap();
    let worker = Worker {
        config: config.clone(),
        rpc: rpc.clone(),
        db: pool.clone(),
        quote_key: [7; 32],
        submission_key: support::submission_keys(),
        fee_key: support::fee_key(),
        signer: Some(executor.clone()),
    };
    let journal = Journal::load(root.join("journal.bin"), [9; 32], "deposits".into()).unwrap();
    let mut api = api::Api::new(config.clone(), rpc, pool.clone(), [7; 32], [8; 32]);
    api.direct = Some(Direct::start(worker, journal).0);
    let app = api::router(Arc::new(api));

    // A quote: the test fee, the owner's adapter nonce (9 on the stub chain), signed.
    let (status, quote) = post(
        &app,
        "/relay/deposits/quote",
        &json!({"owner": owner.address(), "position": position, "amount": "1000"}),
        10,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{quote}");
    assert_eq!(quote["maxFee"], "10");
    assert_eq!(quote["nonce"], "9");
    assert_eq!(quote["adapter"], json!(ADAPTER));
    assert_eq!(quote["executor"], json!(executor.address()));
    let parsed: Quote = serde_json::from_value(quote.clone()).unwrap();
    crate::domain::quote::verify(
        &[7; 32],
        &parsed.signing_bytes().unwrap(),
        &parsed.signature,
    )
    .unwrap();
    // ETH and amounts below the fee are not quoted.
    let (status, refused) = post(
        &app,
        "/relay/deposits/quote",
        &json!({"owner": owner.address(), "position": B256::ZERO, "amount": "1000"}),
        11,
    )
    .await;
    assert_eq!(
        (status, refused["error"].as_str()),
        (StatusCode::UNPROCESSABLE_ENTITY, Some("eth_unsupported"))
    );
    let (status, refused) = post(
        &app,
        "/relay/deposits/quote",
        &json!({"owner": owner.address(), "position": position, "amount": "10"}),
        12,
    )
    .await;
    assert_eq!(
        (status, refused["error"].as_str()),
        (StatusCode::UNPROCESSABLE_ENTITY, Some("amount_below_fee"))
    );

    let request = |amount: &str| Request {
        owner: owner.address(),
        position,
        amount: amount.into(),
        precommitment: B256::with_last_byte(5),
        min_shares: "1".into(),
        memo_hash: B256::repeat_byte(0xab),
        hint: B256::repeat_byte(0xcd),
        executor: executor.address(),
        max_fee: "10".into(),
        nonce: "9".into(),
        deadline: parsed.deadline.clone(),
    };
    let signed = |request: Request| {
        let checked = request
            .checked(&config, crate::transport::rpc::now())
            .unwrap();
        let signature = owner
            .sign_hash_sync(&deposit::digest(config.chain_id, ADAPTER, &checked))
            .unwrap();
        json!({
            "request": request,
            "signature": format!("0x{}", hex::encode(signature.as_bytes())),
            "permitSignature": "0x",
        })
    };
    let body = signed(request("1000"));
    let (status, accepted) = post(&app, "/relay/deposits", &body, 20).await;
    assert_eq!(status, StatusCode::ACCEPTED, "{accepted}");
    assert_eq!(accepted["status"], "sent", "{accepted}");
    assert_eq!(accepted["fee"], "10");
    assert!(accepted["transactionHash"].is_string());
    let id = accepted["id"].as_str().unwrap().to_owned();
    // The exact request again: the same job, nothing sent twice.
    let (status, again) = post(&app, "/relay/deposits", &body, 21).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(again, accepted);
    // Another request with the owner's nonce: refused while the first may execute.
    let (status, conflict) = post(&app, "/relay/deposits", &signed(request("2000")), 22).await;
    assert_eq!(
        (status, conflict["error"].as_str()),
        (StatusCode::CONFLICT, Some("nonce_reserved"))
    );
    let (status, read) = get(&app, &format!("/relay/deposits/{id}")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(read["status"], "sent");
    // A new job is its accepting request's to send: no runner round takes it during that send.
    // (They raced: the runner found the executor busy with the handler's own transaction, and its
    // save erased the sent hash, so the deposit read as failed once it mined.)
    let scope = Scope {
        chain_id: config.chain_id,
        adapter: ADAPTER,
    };
    let mut fresh = request("4000");
    fresh.nonce = "10".into();
    let submission: Submission = serde_json::from_value(signed(fresh)).unwrap();
    let now = crate::transport::rpc::now();
    let fresh_id = B256::repeat_byte(0x44);
    let lease = store::LEASE_SECONDS;
    assert!(matches!(
        store::reserve(
            &pool,
            scope,
            fresh_id,
            &submission,
            U256::from(10),
            now + 600,
            now,
        )
        .await
        .unwrap(),
        Reserved::Job(_)
    ));
    let due = |at: u64| {
        let pool = pool.clone();
        async move {
            store::due(&pool, scope, at, 16, 1)
                .await
                .unwrap()
                .into_iter()
                .map(|job| job.id)
                .collect::<Vec<_>>()
        }
    };
    assert!(!due(now).await.contains(&fresh_id));
    // A send that never saved: the runner takes the job once the lease ends.
    assert!(due(now + lease).await.contains(&fresh_id));
    let (status, missing) = get(&app, &format!("/relay/deposits/{}", B256::ZERO)).await;
    assert_eq!(
        (status, missing["error"].as_str()),
        (StatusCode::NOT_FOUND, Some("not_found"))
    );
    // Signed by someone else, for another executor, or with unsupported fields: refused.
    let mut forged = signed(request("3000"));
    forged["request"]["owner"] = json!(Address::repeat_byte(4));
    let (status, refused) = post(&app, "/relay/deposits", &forged, 23).await;
    assert_eq!(
        (status, refused["error"].as_str()),
        (StatusCode::UNPROCESSABLE_ENTITY, Some("invalid_signature"))
    );
    let mut other = request("3000");
    other.executor = Address::repeat_byte(5);
    let mut elsewhere = signed(request("3000"));
    elsewhere["request"] = json!(other);
    let (status, refused) = post(&app, "/relay/deposits", &elsewhere, 24).await;
    assert_eq!(
        (status, refused["error"].as_str()),
        (StatusCode::UNPROCESSABLE_ENTITY, Some("wrong_executor"))
    );
    let mut old = signed(request("3000"));
    old["request"]["recoveryHash"] = json!(B256::repeat_byte(1));
    let (status, refused) = post(&app, "/relay/deposits", &old, 25).await;
    assert_eq!(
        (status, refused["error"].as_str()),
        (StatusCode::BAD_REQUEST, Some("unsupported_format"))
    );
    server.abort();
    drop(database);
}
