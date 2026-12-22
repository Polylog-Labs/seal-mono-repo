use super::super::super::{
    storage::db,
    tests::support::{self, MockChain},
};
use super::{tests::engine_fixture, *};
use alloy::{
    consensus::{Transaction, transaction::SignerRecoverable},
    primitives::U256,
};
use std::{fs, path::PathBuf, sync::atomic::Ordering};

async fn stranded() -> (Engine, String, Arc<MockChain>, JoinHandle<()>, PathBuf) {
    let pool = db::lazy_pool("postgresql://test:test@127.0.0.1:1/test?sslmode=require").unwrap();
    let (mut engine, chain, server, root) = engine_fixture(support::config(), pool).await;
    chain
        .empty_accounts
        .lock()
        .unwrap()
        .push(engine.worker.config.executor.to_string());
    // Reproduce the VPS journal: one saved transaction at 4, nextNonce 5,
    // chain latest/pending 2 and no saved transaction for slots 2 and 3.
    chain.latest_nonce.store(4, Ordering::SeqCst);
    chain.broadcast_unavailable.store(true, Ordering::SeqCst);
    let request = serde_json::to_value(
        support::direct_fixture(&engine.worker.config, &engine.worker.rpc)
            .await
            .enqueue,
    )
    .unwrap();
    let id = journal::id(request["quote"]["id"].as_str().unwrap()).unwrap();
    assert_eq!(engine.submit(request).await.unwrap()["state"], "signed");
    chain.latest_nonce.store(2, Ordering::SeqCst);
    chain.broadcast_unavailable.store(false, Ordering::SeqCst);
    (engine, id, chain, server, root)
}

fn receipt(hash: &Value) -> Value {
    json!({"transactionHash":hash,"blockNumber":"0x64","blockHash":format!("0x{}", "aa".repeat(32)),"status":"0x1"})
}

#[tokio::test]
async fn missing_nonces_two_and_three_are_saved_before_broadcast_and_unlock_original_four() {
    let (mut engine, id, chain, server, root) = stranded().await;
    let original = engine.journal.data.records[&id].signed.clone().unwrap();
    let before = uint(&engine.journal.data.budgets[&(now() / 86400).to_string()]).unwrap();
    let mut repairs = U256::ZERO;
    for missing in [2, 3] {
        let sent = chain.broadcasts.load(Ordering::SeqCst);
        engine.recover_gap().await.unwrap();
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), sent);
        let saved = engine.journal.data.nonce_repair.clone().unwrap();
        let tx = nonce::decode(saved["raw"].as_str().unwrap()).unwrap();
        assert_eq!(tx.nonce(), missing);
        assert_eq!(tx.recover_signer().unwrap(), engine.worker.config.executor);
        assert_eq!(tx.to(), Some(engine.worker.config.executor));
        assert_eq!(tx.gas_limit(), 21000);
        assert!(tx.input().is_empty() && tx.value().is_zero());
        repairs += uint(saved["cost"].as_str().unwrap()).unwrap();
        assert_eq!(engine.journal.data.next_nonce, 5);
        assert_eq!(
            engine.journal.data.records[&id].signed,
            Some(original.clone())
        );
        let budget = engine.journal.data.budgets.clone();
        engine.journal = Journal::load(root.join("journal.bin"), [9; 32], "test".into()).unwrap();
        engine.recover_gap().await.unwrap();
        engine.recover_gap().await.unwrap();
        assert_eq!(engine.journal.data.budgets, budget);
        assert!(
            chain.sent_raw.lock().unwrap()[sent..]
                .iter()
                .all(|raw| raw == saved["raw"].as_str().unwrap())
        );
        assert_eq!(
            engine
                .advance(&id, true)
                .await
                .unwrap_err()
                .downcast_ref::<nonce::Delay>()
                .unwrap()
                .0,
            "executor_nonce_gap"
        );
        chain.latest_nonce.store(missing + 1, Ordering::SeqCst);
        chain.receipts.lock().unwrap().insert(
            saved["hash"].as_str().unwrap().into(),
            receipt(&saved["hash"]),
        );
        engine.recover_gap().await.unwrap();
        assert!(engine.journal.data.nonce_repair.is_none());
    }
    assert_eq!(
        uint(&engine.journal.data.budgets[&(now() / 86400).to_string()]).unwrap(),
        before + repairs
    );
    engine.advance(&id, true).await.unwrap();
    assert_eq!(engine.journal.data.records[&id].state, "broadcast");
    assert_eq!(
        chain.sent_raw.lock().unwrap().last().unwrap(),
        original["raw"].as_str().unwrap()
    );
    let sent = chain.broadcasts.load(Ordering::SeqCst);
    engine.recover_gap().await.unwrap();
    assert_eq!(chain.broadcasts.load(Ordering::SeqCst), sent);
    assert!(
        engine.journal.data.nonce_repair.is_none(),
        "Saved nonce 4 must recover its own transaction"
    );
    chain.latest_nonce.store(5, Ordering::SeqCst);
    chain.receipts.lock().unwrap().insert(
        original["hash"].as_str().unwrap().into(),
        receipt(&original["hash"]),
    );
    engine.advance(&id, true).await.unwrap();
    assert_eq!(engine.journal.data.records[&id].state, "confirmed");
    engine.recover_gap().await.unwrap();
    assert!(engine.journal.data.nonce_repair.is_none());
    assert_eq!(engine.journal.data.next_nonce, 5);
    fs::remove_dir_all(root).unwrap();
    server.abort();
}

#[tokio::test]
async fn nonce_repairs_respect_pending_transactions_policies_reservations_and_invalid_journals() {
    let (mut engine, id, chain, server, root) = stranded().await;
    let config = engine.worker.config.clone();
    let data = engine.journal.data.clone();
    for reason in [
        "executor_pending_nonce",
        "signing_paused",
        "replacement_budget",
        "daily_budget",
        "insufficient_balance",
        "executor_not_plain_account",
        "invalid_saved_nonce",
    ] {
        engine.worker.config = config.clone();
        let mut next = data.clone();
        chain.pending_nonce.store(2, Ordering::SeqCst);
        *chain.balance_wei.lock().unwrap() = None;
        *chain.empty_accounts.lock().unwrap() = vec![config.executor.to_string()];
        match reason {
            "executor_pending_nonce" => chain.pending_nonce.store(3, Ordering::SeqCst),
            "signing_paused" => engine.worker.config.pause_signing = true,
            "replacement_budget" => engine.worker.config.max_transaction_wei = "1".into(),
            "daily_budget" => engine.worker.config.daily_budget_wei = "0".into(),
            "insufficient_balance" => *chain.balance_wei.lock().unwrap() = Some(63000),
            "executor_not_plain_account" => chain.empty_accounts.lock().unwrap().clear(),
            _ => next.records.get_mut(&id).unwrap().signed.as_mut().unwrap()["nonce"] = json!(2),
        }
        engine.journal.commit(next).unwrap();
        let error = engine.recover_gap().await.unwrap_err();
        assert_eq!(error.downcast_ref::<nonce::Delay>().unwrap().0, reason);
        assert!(engine.journal.data.nonce_repair.is_none());
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 0);
    }
    fs::remove_dir_all(root).unwrap();
    server.abort();
}

#[tokio::test]
async fn nonce_repair_replacements_keep_the_slot_and_reconcile_any_saved_candidate() {
    let (mut engine, _, chain, server, root) = stranded().await;
    engine.recover_gap().await.unwrap();
    let first = engine.journal.data.nonce_repair.clone().unwrap();
    let budget = engine.journal.data.budgets.clone();
    chain.broadcast_unavailable.store(true, Ordering::SeqCst);
    assert_eq!(
        engine
            .recover_gap()
            .await
            .unwrap_err()
            .downcast_ref::<nonce::Delay>()
            .unwrap()
            .0,
        "nonce_repair_broadcast_pending"
    );
    assert_eq!(engine.journal.data.budgets, budget);
    assert_eq!(engine.journal.data.nonce_repair, Some(first.clone()));
    chain.base_fee.store(3, Ordering::SeqCst);
    let mut data = engine.journal.data.clone();
    data.nonce_repair.as_mut().unwrap()["signedAt"] = json!(now() - 120);
    engine.journal.commit(data).unwrap();
    engine.recover_gap().await.unwrap();
    let replacement = engine.journal.data.nonce_repair.clone().unwrap();
    assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 0);
    assert_eq!(replacement["previousRaw"], json!([first["raw"]]));
    assert_eq!(replacement["nonce"], first["nonce"]);
    assert_ne!(replacement["raw"], first["raw"]);
    assert!(
        uint(replacement["cost"].as_str().unwrap()).unwrap()
            > uint(first["cost"].as_str().unwrap()).unwrap()
    );
    let reserved = engine.journal.data.budgets.clone();
    engine.journal = Journal::load(root.join("journal.bin"), [9; 32], "test".into()).unwrap();
    chain.broadcast_unavailable.store(false, Ordering::SeqCst);
    engine.recover_gap().await.unwrap();
    assert_eq!(
        chain.sent_raw.lock().unwrap().last().unwrap(),
        replacement["raw"].as_str().unwrap()
    );
    assert_eq!(engine.journal.data.budgets, reserved);
    chain.latest_nonce.store(3, Ordering::SeqCst);
    // The first candidate won. Its receipt replaces the whole bumped reservation once.
    let mut mined = receipt(&first["hash"]);
    mined["gasUsed"] = json!("0x5208");
    mined["effectiveGasPrice"] = json!("0x1");
    chain
        .receipts
        .lock()
        .unwrap()
        .insert(first["hash"].as_str().unwrap().into(), mined);
    engine.recover_gap().await.unwrap();
    assert!(engine.journal.data.nonce_repair.is_none());
    let day = replacement["budgetDay"].to_string();
    let maximum = uint(replacement["cost"].as_str().unwrap()).unwrap();
    assert_eq!(
        uint(&engine.journal.data.budgets[&day]).unwrap(),
        uint(&reserved[&day]).unwrap() - maximum + U256::from(21_000)
    );
    fs::remove_dir_all(root).unwrap();
    server.abort();
}

#[tokio::test]
async fn nonce_repair_write_failure_never_broadcasts_or_advances_accounting() {
    let (mut engine, id, chain, server, root) = stranded().await;
    let budget = engine.journal.data.budgets.clone();
    let original = engine.journal.data.records[&id].signed.clone();
    fs::remove_file(root.join("journal.bin")).unwrap();
    fs::create_dir(root.join("journal.bin")).unwrap();
    for _ in 0..2 {
        assert!(engine.recover_gap().await.is_err());
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 0);
        assert!(engine.journal.data.nonce_repair.is_none());
        assert_eq!(engine.journal.data.next_nonce, 5);
        assert_eq!(engine.journal.data.budgets, budget);
        assert_eq!(engine.journal.data.records[&id].signed, original);
    }
    fs::remove_dir_all(root).unwrap();
    server.abort();
}

#[tokio::test]
async fn nonce_repair_without_a_receipt_waits_for_finalized_consumption() {
    let (mut engine, _, chain, server, root) = stranded().await;
    engine.recover_gap().await.unwrap();
    let saved = engine.journal.data.nonce_repair.clone();
    chain.latest_nonce.store(3, Ordering::SeqCst);
    *chain.finalized_nonce.lock().unwrap() = Some(2);
    engine.recover_gap().await.unwrap();
    assert_eq!(engine.journal.data.nonce_repair, saved);
    *chain.finalized_nonce.lock().unwrap() = Some(3);
    engine.recover_gap().await.unwrap();
    assert!(engine.journal.data.nonce_repair.is_none());
    assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 0);
    assert_eq!(engine.journal.data.next_nonce, 5);
    fs::remove_dir_all(root).unwrap();
    server.abort();
}
