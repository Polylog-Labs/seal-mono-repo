use super::super::{
    domain::quote::Quote,
    runtime::worker::{DirectSigned, evaluate_direct, recover_direct, recover_direct_with_policy},
    transport::{admission::AdmissionError, rpc},
};
use super::support::*;
use alloy::signers::local::Secp256k1Signer;
use std::sync::atomic::Ordering;

#[tokio::test]
async fn direct_execution_validates_without_postgres_and_replays_the_exact_signed_transaction() {
    let (rpc, chain, server) = mock().await;
    let mut c = config();
    let signer = Secp256k1Signer::random();
    c.executor = signer.address();
    enable_test_signing(&mut c);
    c.code_hashes = rpc
        .deployment_hashes(&c, &rpc.head(&c).await.unwrap())
        .await
        .unwrap();
    let prepared = evaluate_direct(
        &c,
        &rpc,
        direct_fixture(&c, &rpc).await,
        &[7; 32],
        &crate::tests::support::submission_keys(),
        &crate::tests::support::fee_key(),
        Some(&signer),
    )
    .await
    .unwrap();
    assert_eq!(prepared["state"], "signed");
    assert_eq!(prepared["nonce"], 0);
    assert_eq!(
        chain.broadcasts.load(Ordering::SeqCst),
        0,
        "preparation never broadcasts before local storage"
    );
    let saved = || DirectSigned {
        raw: prepared["raw"].as_str().unwrap().into(),
        quote: serde_json::from_value(prepared["quote"].clone()).unwrap(),
        cost: prepared["cost"].as_str().unwrap().into(),
        priced_gas: None,
    };
    for _ in 0..2 {
        let sent = recover_direct(&c, &rpc, saved(), &[7; 32]).await.unwrap();
        assert_eq!(sent["state"], "broadcast");
        assert_eq!(sent["hash"], prepared["hash"]);
    }
    assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 2);
    chain.confirmed.store(true, Ordering::SeqCst);
    assert_eq!(
        recover_direct(&c, &rpc, saved(), &[7; 32]).await.unwrap()["state"],
        "confirmed"
    );
    chain.wrong_receipt.store(true, Ordering::SeqCst);
    assert!(recover_direct(&c, &rpc, saved(), &[7; 32]).await.is_err());
    server.abort();
}

#[tokio::test]
async fn direct_execution_defers_economic_failures_but_never_queues_invalid_proofs() {
    let (rpc, chain, server) = mock().await;
    let mut c = config();
    let signer = Secp256k1Signer::random();
    c.executor = signer.address();
    c.code_hashes = rpc
        .deployment_hashes(&c, &rpc.head(&c).await.unwrap())
        .await
        .unwrap();
    c.mode = "profitable".into();
    let decision = evaluate_direct(
        &c,
        &rpc,
        direct_fixture(&c, &rpc).await,
        &[7; 32],
        &crate::tests::support::submission_keys(),
        &crate::tests::support::fee_key(),
        Some(&signer),
    )
    .await
    .unwrap();
    assert_eq!(decision["state"], "deferred");
    assert_eq!(decision["reason"], "not_profitable_or_pricing_unavailable");
    enable_test_signing(&mut c);
    let mut input = direct_fixture(&c, &rpc).await;
    input.outstanding_wei = "1000000000000000000".into();
    assert_eq!(
        evaluate_direct(
            &c,
            &rpc,
            input,
            &[7; 32],
            &crate::tests::support::submission_keys(),
            &crate::tests::support::fee_key(),
            Some(&signer)
        )
        .await
        .unwrap()["reason"],
        "insufficient_balance"
    );
    let mut input = direct_fixture(&c, &rpc).await;
    input.daily_spent_wei = c.daily_budget_wei.clone();
    assert_eq!(
        evaluate_direct(
            &c,
            &rpc,
            input,
            &[7; 32],
            &crate::tests::support::submission_keys(),
            &crate::tests::support::fee_key(),
            Some(&signer)
        )
        .await
        .unwrap()["reason"],
        "daily_budget"
    );
    let input = direct_fixture(&c, &rpc).await;
    chain.revert.store(true, Ordering::SeqCst);
    let error = evaluate_direct(
        &c,
        &rpc,
        input,
        &[7; 32],
        &crate::tests::support::submission_keys(),
        &crate::tests::support::fee_key(),
        Some(&signer),
    )
    .await
    .unwrap_err();
    assert!(matches!(
        error.downcast_ref::<AdmissionError>(),
        Some(AdmissionError::SimulationFailed(_))
    ));
    assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 0);
    server.abort();
}

#[tokio::test]
async fn sponsored_direct_execution_preserves_admission_checks_and_exact_signed_recovery() {
    let (rpc, chain, server) = mock().await;
    let mut c = config();
    let signer = Secp256k1Signer::random();
    c.executor = signer.address();
    c.chain_id = 11155111;
    chain.chain_id.store(c.chain_id, Ordering::SeqCst);
    c.mode = "test-subsidy".into();
    c.subsidize_testnet_gas = true;
    for asset in c.assets.values_mut() {
        asset.symbol = Some("WETH".into());
    }
    c.validate().unwrap();
    c.code_hashes = rpc
        .deployment_hashes(&c, &rpc.head(&c).await.unwrap())
        .await
        .unwrap();
    for case in [
        "valid",
        "balance",
        "daily_budget",
        "gas_limit",
        "paused",
        "transaction_budget",
        "expired",
        "invalid_proof",
        "revert",
    ] {
        let mut policy = c.clone();
        let mut input = direct_fixture(&c, &rpc).await;
        chain.estimate.store(0, Ordering::SeqCst);
        chain.revert.store(false, Ordering::SeqCst);
        match case {
            "balance" => input.outstanding_wei = "1000000000000000000".into(),
            "daily_budget" => input.daily_spent_wei = c.daily_budget_wei.clone(),
            "gas_limit" => {
                chain.estimate.store(1_000_001, Ordering::SeqCst);
            }
            "paused" => policy.pause_signing = true,
            "transaction_budget" => policy.max_transaction_wei = "1".into(),
            "expired" => {
                input.enqueue.quote.deadline = (rpc::now() - 1).to_string();
                authenticate(&mut input.enqueue.quote);
                input
                    .enqueue
                    .quote
                    .authenticate_retry(&c, &[7; 32])
                    .unwrap();
            }
            "invalid_proof" => {
                // Public values bound to another pool's scope.
                input.enqueue = enqueue_with(&c, &input.enqueue.quote, |plain| {
                    if let crate::domain::relay::Action::Transact(action) =
                        &mut plain.submission.request.actions[0]
                    {
                        // The first limb of the scope (`TransactValues::SCOPE`).
                        action.pv[118] ^= 1;
                    }
                });
            }
            "revert" => {
                chain.revert.store(true, Ordering::SeqCst);
            }
            _ => {}
        }
        let result = evaluate_direct(
            &policy,
            &rpc,
            input,
            &[7; 32],
            &crate::tests::support::submission_keys(),
            &crate::tests::support::fee_key(),
            Some(&signer),
        )
        .await;
        if case == "revert" {
            assert!(matches!(
                result.unwrap_err().downcast_ref::<AdmissionError>(),
                Some(AdmissionError::SimulationFailed(_))
            ));
            continue;
        }
        let decision = result.unwrap();
        if case == "valid" {
            assert_eq!(decision["state"], "signed");
            let saved = || DirectSigned {
                raw: decision["raw"].as_str().unwrap().into(),
                quote: serde_json::from_value(decision["quote"].clone()).unwrap(),
                cost: decision["cost"].as_str().unwrap().into(),
                priced_gas: None,
            };
            let original = recover_direct(&c, &rpc, saved(), &[7; 32]).await.unwrap();
            let retry = recover_direct(&c, &rpc, saved(), &[7; 32]).await.unwrap();
            assert_eq!(original["hash"], decision["hash"]);
            assert_eq!(retry, original);
        } else {
            let reason = match case {
                "balance" => "insufficient_balance",
                "paused" => "signing_paused",
                "transaction_budget" => "not_profitable_or_pricing_unavailable",
                "expired" | "invalid_proof" => "invalid_intent",
                other => other,
            };
            assert_eq!(decision["reason"], reason, "{case}");
        }
    }
    assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 2);
    server.abort();
}

#[tokio::test]
async fn signed_recovery_stops_expired_or_contract_rejected_intents_but_keeps_rpc_failures_retryable()
 {
    for outcome in ["expired", "contract", "rpc"] {
        let (rpc, chain, server) = mock().await;
        let mut c = config();
        let signer = Secp256k1Signer::random();
        c.executor = signer.address();
        enable_test_signing(&mut c);
        c.code_hashes = rpc
            .deployment_hashes(&c, &rpc.head(&c).await.unwrap())
            .await
            .unwrap();
        let prepared = evaluate_direct(
            &c,
            &rpc,
            direct_fixture(&c, &rpc).await,
            &[7; 32],
            &crate::tests::support::submission_keys(),
            &crate::tests::support::fee_key(),
            Some(&signer),
        )
        .await
        .unwrap();
        assert_eq!(prepared["state"], "signed");
        let mut quote: Quote = serde_json::from_value(prepared["quote"].clone()).unwrap();
        if outcome == "expired" {
            quote.deadline = (rpc::now() - 1).to_string();
            authenticate(&mut quote);
        } else if outcome == "contract" {
            chain.revert.store(true, Ordering::SeqCst);
        } else {
            chain.simulation_unavailable.store(true, Ordering::SeqCst);
        }
        let saved = || DirectSigned {
            raw: prepared["raw"].as_str().unwrap().into(),
            quote: quote.clone(),
            cost: prepared["cost"].as_str().unwrap().into(),
            priced_gas: None,
        };
        let result = recover_direct(&c, &rpc, saved(), &[7; 32]).await;
        if outcome == "rpc" {
            assert_eq!(
                result.unwrap_err().downcast_ref::<AdmissionError>(),
                Some(&AdmissionError::RpcUnavailable)
            );
            chain.simulation_unavailable.store(false, Ordering::SeqCst);
            assert_eq!(
                recover_direct(&c, &rpc, saved(), &[7; 32]).await.unwrap()["state"],
                "broadcast"
            );
        } else {
            let result = result.unwrap();
            assert_eq!(result["state"], "rejected");
            assert_eq!(
                result["reason"],
                if outcome == "expired" {
                    "expired"
                } else {
                    "simulation_failed"
                }
            );
            assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 0);
            // Even if a temporary contract condition improves, a rejected intent
            // must not execute again. Recovery remains receipt-only after restart.
            chain.revert.store(false, Ordering::SeqCst);
            assert_eq!(
                recover_direct_with_policy(&c, &rpc, saved(), &[7; 32], true)
                    .await
                    .unwrap()["state"],
                "receipt_pending"
            );
            assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 0);
        }
        // A canonical receipt takes precedence even after expiry or rejection.
        chain.confirmed.store(true, Ordering::SeqCst);
        assert_eq!(
            recover_direct_with_policy(&c, &rpc, saved(), &[7; 32], true)
                .await
                .unwrap()["state"],
            "confirmed"
        );
        server.abort();
    }
}
