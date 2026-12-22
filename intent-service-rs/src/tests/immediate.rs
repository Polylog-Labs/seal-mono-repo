//! The immediate lane: a proof against the pool's current, uncommitted root is accepted at once
//! under a quote that priced that root's commit (`newRoot`). The relayer sends `commitRoot` first
//! and signs the spend once the pool knows the root, so no spend it signs commits a root inline.
//! No keeper and no timer: the relayer sends nothing it was not asked to.
use super::super::{
    domain::{quote::Quote, relay},
    runtime::worker::evaluate_direct,
    transport::admission::AdmissionError,
};
use super::support::*;
use alloy::{primitives::Address, signers::local::Secp256k1Signer};
use std::sync::atomic::Ordering;

/// The root the default transfer submission proves against.
fn root_of(c: &crate::config::Config, quote: &Quote) -> alloy::primitives::B256 {
    let plain = super::relay_wire::submission(&quote.operation, quote, c.executor, Address::ZERO);
    let frame = plain.frame();
    let unframed = relay::unframe(&frame).unwrap();
    let deployment = relay::Deployment {
        chain_id: c.chain_id,
        pool: c.pool,
        relayer: c.executor,
        convert_adapter: None,
    };
    relay::check(&unframed, &deployment, false).unwrap()[0].root()
}

async fn signing() -> (
    crate::config::Config,
    crate::transport::rpc::Rpc,
    std::sync::Arc<MockChain>,
    tokio::task::JoinHandle<()>,
    Secp256k1Signer,
) {
    let (rpc, chain, server) = mock().await;
    let mut c = config();
    let signer = Secp256k1Signer::random();
    c.executor = signer.address();
    enable_test_signing(&mut c);
    c.code_hashes = rpc
        .deployment_hashes(&c, &rpc.head(&c).await.unwrap())
        .await
        .unwrap();
    (c, rpc, chain, server, signer)
}

async fn evaluate(
    c: &crate::config::Config,
    rpc: &crate::transport::rpc::Rpc,
    quote: &Quote,
    signer: &Secp256k1Signer,
) -> anyhow::Result<serde_json::Value> {
    evaluate_direct(
        c,
        rpc,
        direct_input(c, &payload(c, quote)),
        &[7; 32],
        &submission_keys(),
        &fee_key(),
        Some(signer),
    )
    .await
}

#[tokio::test]
async fn a_current_root_proof_under_a_new_root_quote_waits_for_its_roots_commit() {
    let (c, rpc, chain, server, signer) = signing().await;
    let mut q = quote(&c, &rpc, "transfer").await;
    q.new_root = true;
    authenticate(&mut q);
    // The pool has not committed the proof's root: it is the current one.
    chain.root_unknown.store(true, Ordering::SeqCst);
    *chain.current_root.lock().unwrap() = Some(root_of(&c, &q));
    // It passes every check a signed spend does, but no bytes that commit the root inline are
    // signed: the engine commits the root first (#381).
    let decision = evaluate(&c, &rpc, &q, &signer).await.unwrap();
    assert_eq!(decision["state"], "commit_root", "{decision}");
    assert!(decision.get("raw").is_none() && decision.get("hash").is_none());
    assert_eq!(decision["nullifiers"].as_array().unwrap().len(), 2);
    assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 0);
    // Once the pool knows the root, the same submission is signed, with no inline commit.
    chain.root_unknown.store(false, Ordering::SeqCst);
    let decision = evaluate(&c, &rpc, &q, &signer).await.unwrap();
    assert_eq!(decision["state"], "signed", "{decision}");
    assert!(decision["gas"].as_u64().unwrap() <= crate::domain::quote::gas_budget(&c, &q).unwrap());
    assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 0);
    server.abort();
}

#[tokio::test]
async fn a_current_root_proof_under_a_quote_without_the_commit_is_refused() {
    let (c, rpc, chain, server, signer) = signing().await;
    let q = quote(&c, &rpc, "transfer").await;
    chain.root_unknown.store(true, Ordering::SeqCst);
    *chain.current_root.lock().unwrap() = Some(root_of(&c, &q));
    let decision = evaluate(&c, &rpc, &q, &signer).await.unwrap();
    assert_eq!(decision["state"], "invalid");
    assert_eq!(decision["reason"], "root_fee_unpaid");
    assert!(decision["message"].as_str().unwrap().contains("newRoot"));
    server.abort();
}

#[tokio::test]
async fn a_root_a_leaf_left_behind_is_refused_as_the_pool_would_so_the_client_proves_again() {
    let (c, rpc, chain, server, signer) = signing().await;
    let mut q = quote(&c, &rpc, "transfer").await;
    q.new_root = true;
    authenticate(&mut q);
    // Neither committed nor current: a deposit landed after the proof.
    chain.root_unknown.store(true, Ordering::SeqCst);
    let error = evaluate(&c, &rpc, &q, &signer).await.unwrap_err();
    assert_eq!(
        error.downcast_ref::<AdmissionError>(),
        Some(&AdmissionError::SimulationFailed("UnknownRoot"))
    );
    assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 0);
    server.abort();
}

#[tokio::test]
async fn a_new_root_quote_prices_the_commit_in_its_one_fee_and_its_gas() {
    let (rpc, _, server) = mock().await;
    let mut c = config();
    c.mode = "simulate".into();
    let plain = Quote::issue_priced(
        &c,
        &rpc,
        &QUOTE_KEY,
        &fee_key(),
        "transfer",
        position(),
        None,
        false,
        crate::domain::relay::Route::Direct,
        crate::domain::relay::DEFAULT_BATCH_TIER,
    )
    .await
    .unwrap();
    let fresh = Quote::issue_priced(
        &c,
        &rpc,
        &QUOTE_KEY,
        &fee_key(),
        "transfer",
        position(),
        None,
        true,
        crate::domain::relay::Route::Direct,
        crate::domain::relay::DEFAULT_BATCH_TIER,
    )
    .await
    .unwrap();
    assert!(!plain.new_root && fresh.new_root);
    let (root_gas, _) = c.root_commit_gas();
    assert_eq!(
        fresh.network_cost.gas.unwrap(),
        plain.network_cost.gas.unwrap() + root_gas
    );
    assert_eq!(
        crate::domain::quote::gas_budget(&c, &fresh).unwrap(),
        crate::domain::quote::gas_budget(&c, &plain).unwrap() + root_gas
    );
    fresh.authenticate(&c, &QUOTE_KEY).unwrap();
    // The flag is signed: a client cannot add it to a quote that did not price the commit.
    let mut forged = plain.clone();
    forged.new_root = true;
    assert!(forged.authenticate(&c, &QUOTE_KEY).is_err());
    server.abort();
}

#[test]
fn the_relayer_runs_no_root_keeper_and_serves_no_root_routes() {
    let source = |path: &str| {
        std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/src/").to_owned() + path)
            .unwrap()
    };
    // Nothing commits roots on a timer, and no route asks for one.
    assert!(
        !std::path::Path::new(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/src/runtime/commit_root.rs"
        ))
        .exists()
    );
    for file in ["runtime/standalone.rs", "transport/api.rs", "config.rs"] {
        let text = source(file);
        assert!(!text.contains("commit_root::"), "{file}");
        assert!(!text.contains("/relay/roots"), "{file}");
        assert!(!text.contains("rootKeeper"), "{file}");
    }
}
