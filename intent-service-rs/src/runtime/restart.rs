//! Resume one executor against the selected Sepolia deployment without replacing keys.

use super::super::{
    config::Config,
    crypto,
    storage::journal::{Journal, Record},
    transport::rpc::{Rpc, now, number},
};
use super::standalone::StartupFailure;
use alloy::{
    consensus::{Transaction, TxEnvelope, transaction::SignerRecoverable},
    eips::eip2718::Decodable2718,
    primitives::keccak256,
};
use anyhow::{Context, Result, ensure};
use serde_json::json;
use std::{
    fs::{self, File},
    path::PathBuf,
};

pub(crate) fn identity(config: &Config) -> String {
    format!(
        "{}:{:#x}:{:#x}",
        config.chain_id, config.pool, config.executor
    )
}

async fn ensure_drained(database: &deadpool_postgres::Pool, saved: &Config) -> Result<()> {
    let pending = async {
        let client = database.get().await?;
        crate::batch::store::unfinished(&client, Some(saved)).await
    }
    .await
    .context(StartupFailure(
        "Cannot check batch recovery for the previous pool. Restore database access before switching pools.",
    ))?;
    ensure!(
        pending.is_empty(),
        StartupFailure(
            "The previous pool has unfinished batch work. Resume that deployment with its own keys and journal until recovery finishes."
        )
    );
    Ok(())
}

pub async fn journal(
    saved: &Config,
    selected: &Config,
    rpc: &Rpc,
    database: &deadpool_postgres::Pool,
    path: PathBuf,
    key: [u8; 32],
) -> Result<Journal> {
    ensure!(
        saved.chain_id == selected.chain_id
            && saved.executor == selected.executor
            && (saved.pool == selected.pool || saved.chain_id == 11155111),
        "Executor identity changed"
    );
    // PostgreSQL owns the queue before signing and after the last receipt.
    // Check the old lane even if its journal is absent or cannot be read.
    if saved.pool != selected.pool {
        ensure_drained(database, saved).await?;
    }
    resume(saved, selected, rpc, database, path, key).await
}

/// Local recovery after checking the executor identity and any old database queue.
async fn resume(
    saved: &Config,
    selected: &Config,
    rpc: &Rpc,
    database: &deadpool_postgres::Pool,
    path: PathBuf,
    key: [u8; 32],
) -> Result<Journal> {
    let target = identity(selected);
    // Journal replacement precedes config replacement: an interrupted run can
    // already have the target identity, and must not reset or archive it again.
    match Journal::open(path.clone(), key, &target) {
        Ok(Some(journal)) => return Ok(journal),
        Ok(None) if saved.pool == selected.pool => return Journal::load(path, key, target),
        Ok(None) => {}
        Err(error) if saved.pool == selected.pool => return Err(error),
        Err(_) => {}
    }
    // Only Sepolia can move pools. Keep its fresh-start path for an absent or
    // unreadable old journal. Once opened, every recovery failure must propagate.
    let Ok(Some(mut journal)) = Journal::open(path.clone(), key, &identity(saved)) else {
        return afresh(path, key, target, selected, rpc).await;
    };
    ensure!(
        !journal.data.needs_original_deployment(),
        StartupFailure(
            "The previous deployment has unfinished work. Resume the previous pool with the same keys and journal, let it finish, then retry the switch."
        )
    );
    let mut next = journal.data.clone();
    // Only finalized chain evidence releases a signed transaction. No old
    // request is re-signed or broadcast while selecting the current deployment.
    for record in next.records.values_mut().filter(|r| r.signed.is_some()) {
        reconcile(record, saved, rpc).await.context(StartupFailure(
            "A saved transaction is not yet safely resolved. Its signed bytes and nonce were preserved. Wait for finality and retry make run; do not delete the journal or generate another wallet.",
        ))?;
    }
    if next.records.values().any(|r| r.remote) {
        database.get().await?.execute(
            "DELETE FROM seal_deferred.intents WHERE chain_id=$1 AND lower(pool)=lower($2) AND lower(executor)=lower($3)",
            &[&(saved.chain_id as i64), &saved.pool.to_string(), &saved.executor.to_string()],
        ).await.context(StartupFailure("Cannot retire saved deferred requests. Check database availability and retry make run; existing keys and recovery data were preserved."))?;
    }
    for record in next.records.values_mut() {
        if record.completed_at.is_none() {
            record.state = "rejected".into();
            record.reason = Some("deployment_changed".into());
            record.completed_at = Some(now());
        }
        record.request = None;
        record.nullifiers.clear();
        record.remote = false;
    }
    // Nonce and daily budget are wallet-wide; retain them even across pools.
    next.next_nonce = next.next_nonce.max(number(
        &rpc.request(
            "eth_getTransactionCount",
            json!([selected.executor, "pending"]),
        )
        .await?,
    )?);
    journal.change_deployment(next, target)?;
    Ok(journal)
}

/// Sets the old journal aside, never deleting it, and starts one for the selected deployment
/// at the executor's pending nonce.
async fn afresh(
    path: PathBuf,
    key: [u8; 32],
    target: String,
    selected: &Config,
    rpc: &Rpc,
) -> Result<Journal> {
    if fs::symlink_metadata(&path).is_ok() {
        let archive = path.with_extension(format!(
            "unresumed-{}.bak",
            hex::encode(&crypto::random_key()[..8])
        ));
        fs::rename(&path, &archive)?;
        File::open(path.parent().context("Missing journal directory")?)?.sync_all()?;
        super::direct::log(
            "recovery journal set aside",
            json!({"archive": archive.file_name().map(|name| name.to_string_lossy().into_owned())}),
        );
    }
    let pending = number(
        &rpc.request(
            "eth_getTransactionCount",
            json!([selected.executor, "pending"]),
        )
        .await?,
    )?;
    let mut journal = Journal::load(path, key, target)?;
    let mut data = journal.data.clone();
    data.next_nonce = pending;
    journal.commit(data)?;
    Ok(journal)
}

pub(super) async fn reconcile(record: &mut Record, saved: &Config, rpc: &Rpc) -> Result<()> {
    let signed = record
        .signed
        .as_ref()
        .context("Missing signed transaction")?;
    let raw = crypto::decode(signed["raw"].as_str().context("Missing signed bytes")?)?;
    let mut remaining = raw.as_slice();
    let tx = TxEnvelope::decode_2718(&mut remaining)?;
    let hash = keccak256(&raw);
    ensure!(
        remaining.is_empty()
            && tx.chain_id() == Some(saved.chain_id)
            && tx.recover_signer()? == saved.executor
            && tx.value().is_zero()
            && record
                .hash
                .as_ref()
                .is_some_and(|h| h.eq_ignore_ascii_case(&format!("{hash:#x}"))),
        "Saved transaction identity mismatch"
    );
    let finalized = rpc
        .request("eth_getBlockByNumber", json!(["finalized", false]))
        .await?;
    let final_number = number(&finalized["number"])?;
    ensure!(
        finalized["hash"].as_str().is_some_and(|h| h.len() == 66),
        "Missing finalized head"
    );
    let receipt = rpc
        .request("eth_getTransactionReceipt", json!([hash]))
        .await?;
    let success = if receipt.is_null() {
        // A replacement can only release this nonce when it is finalized.
        let used = number(
            &rpc.request(
                "eth_getTransactionCount",
                json!([saved.executor, finalized["number"]]),
            )
            .await?,
        )?;
        ensure!(used > tx.nonce(), "Signed transaction still unresolved");
        record.reason = Some("nonce_consumed".into());
        false
    } else {
        ensure!(
            receipt["transactionHash"]
                .as_str()
                .is_some_and(|h| h.eq_ignore_ascii_case(&format!("{hash:#x}"))),
            "Receipt mismatch"
        );
        ensure!(
            number(&receipt["blockNumber"])? <= final_number,
            "Receipt not finalized"
        );
        let canonical = rpc
            .request(
                "eth_getBlockByNumber",
                json!([receipt["blockNumber"], false]),
            )
            .await?;
        ensure!(
            canonical["hash"].as_str().is_some_and(|h| h.len() == 66)
                && canonical["hash"] == receipt["blockHash"],
            "Noncanonical receipt"
        );
        let status = number(&receipt["status"])?;
        ensure!(status <= 1, "Invalid receipt status");
        record.reason = (status == 0).then(|| "transaction_reverted".into());
        status == 1
    };
    let final_check = rpc
        .request("eth_getBlockByNumber", json!([finalized["number"], false]))
        .await?;
    ensure!(
        final_check["hash"] == finalized["hash"],
        "Finalized head changed"
    );
    record.state = if success { "confirmed" } else { "rejected" }.into();
    record.signed = None;
    record.completed_at = Some(now());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::super::{
        storage::{db, journal},
        tests::support,
    };
    use super::*;
    use alloy::{
        consensus::{SignableTransaction, TxEip1559},
        eips::Encodable2718,
        primitives::TxKind,
        signers::{SignerSync, local::Secp256k1Signer},
    };
    use std::{env, fs, sync::atomic::Ordering};

    #[tokio::test]
    #[ignore = "Starts a disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
    async fn postgres_pool_switch_waits_for_its_own_batch_lane() {
        let db = crate::tests::postgres::Database::start();
        let database = db.pool();
        let path = db.root.join("journal.bin");
        let mut saved = support::config();
        saved.chain_id = 11155111;
        let mut selected = saved.clone();
        selected.pool = "0x0000000000000000000000000000000000000999"
            .parse()
            .unwrap();
        let (rpc, chain, task) = support::mock().await;
        ensure_drained(&database, &saved).await.unwrap();
        let client = database.get().await.unwrap();
        client
            .batch_execute(include_str!("../../migrations/040_batch.sql"))
            .await
            .unwrap();
        client
            .execute(
                "INSERT INTO seal_batch.batches VALUES
             ('ours',11155111,$1,$2,true,'{}',1), ('other',11155111,$1,'other',true,'{}',1),
             ('elsewhere',11155111,'other',$2,true,'{}',1), ('mainnet',1,$1,$2,true,'{}',1)",
                &[&saved.pool.to_string(), &saved.executor.to_string()],
            )
            .await
            .unwrap();
        let switch = || journal(&saved, &selected, &rpc, &database, path.clone(), [9; 32]);
        assert!(switch().await.is_err());
        assert!(!path.exists());
        // A restart on the original deployment must still be able to recover.
        journal(&saved, &saved, &rpc, &database, path.clone(), [9; 32])
            .await
            .unwrap();
        let before = fs::read(&path).unwrap();
        client
            .batch_execute("UPDATE seal_batch.batches SET open=false WHERE id='ours'")
            .await
            .unwrap();
        client.execute(
            "INSERT INTO seal_batch.slots VALUES(repeat('ab',32),11155111,$1,$2,'queued','{}','','',1)",
            &[&saved.pool.to_string(), &saved.executor.to_string()],
        ).await.unwrap();
        assert!(switch().await.is_err());
        assert_eq!(fs::read(&path).unwrap(), before);
        client
            .batch_execute("UPDATE seal_batch.slots SET status='expired'")
            .await
            .unwrap();
        assert_eq!(switch().await.unwrap().data.identity, identity(&selected));
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 0);
        task.abort();
    }

    #[tokio::test]
    async fn restart_preserves_wallet_accounting_and_recovers_interrupted_config_save() {
        let root = env::temp_dir().join(format!(
            "seal-restart-{}",
            hex::encode(crypto::random_key())
        ));
        journal::private_dir(&root).unwrap();
        let path = root.join("journal.bin");
        let mut saved = support::config();
        saved.chain_id = 11155111;
        let signer = Secp256k1Signer::random();
        saved.executor = signer.address();
        let mut selected = saved.clone();
        selected.pool = "0x0000000000000000000000000000000000000999"
            .parse()
            .unwrap();
        let (rpc, chain, task) = support::mock().await;
        let database =
            db::lazy_pool("postgresql://test:test@127.0.0.1:1/test?sslmode=require").unwrap();
        let target = identity(&selected);
        // Mainnet never switches pools, even before reading the database.
        let mut mainnet = saved.clone();
        mainnet.chain_id = 1;
        let mut other = selected.clone();
        other.chain_id = 1;
        let failure = journal(&mainnet, &other, &rpc, &database, path.clone(), [9; 32])
            .await
            .err()
            .unwrap();
        assert_eq!(failure.to_string(), "Executor identity changed");
        // No transition on an unavailable database. Exercise the journal-only
        // recovery cases below independently of the PostgreSQL tests.
        assert!(
            journal(&saved, &selected, &rpc, &database, path.clone(), [9; 32])
                .await
                .is_err()
        );
        assert!(!path.exists());
        // Starting, a Sepolia executor whose journal is gone begins afresh at its pending nonce.
        let fresh = resume(&saved, &selected, &rpc, &database, path.clone(), [9; 32])
            .await
            .unwrap();
        assert_eq!(fresh.data.identity, target);
        assert!(fresh.data.records.is_empty());
        drop(fresh);
        fs::remove_file(&path).unwrap();
        let mut original = Journal::load(path.clone(), [9; 32], identity(&saved)).unwrap();
        let mut data = original.data.clone();
        data.next_nonce = 7;
        data.budgets
            .insert((now() / 86400).to_string(), "123456".into());
        data.fee_notes
            .insert("fee-note".into(), "private-payload".into());
        for field in ["batch", "nonce", "rfq"] {
            let mut outstanding = data.clone();
            match field {
                "batch" => outstanding.batch = Some(json!({"raw":"opaque"})),
                "nonce" => outstanding.nonce_repair = Some(json!({"nonce":6})),
                _ => {
                    outstanding.rfq_bundle = Some(journal::RfqBundle {
                        raw: "opaque".into(),
                        attempted_block: None,
                    })
                }
            }
            original.commit(outstanding.clone()).unwrap();
            let before = fs::read(&path).unwrap();
            assert!(
                resume(&saved, &selected, &rpc, &database, path.clone(), [9; 32])
                    .await
                    .is_err(),
                "{field}"
            );
            assert_eq!(fs::read(&path).unwrap(), before);
            assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
            let same = journal(&saved, &saved, &rpc, &database, path.clone(), [9; 32])
                .await
                .unwrap();
            assert!(same.data == outstanding);
        }
        let pending = Record {
            progress: None,
            digest: "digest".into(),
            state: "deferred".into(),
            deadline: now() + 900,
            nullifiers: vec!["nullifier".into()],
            request: Some(json!({"envelope":"private"})),
            signed: None,
            hash: None,
            reason: None,
            remote: false,
            completed_at: None,
            operation: None,
            follow_up: None,
        };
        data.records.insert("unsigned".into(), pending.clone());
        let tx = TxEip1559 {
            chain_id: saved.chain_id,
            nonce: 6,
            gas_limit: 100000,
            to: TxKind::Call(saved.pool),
            ..Default::default()
        };
        let signature = signer.sign_hash_sync(&tx.signature_hash()).unwrap();
        let raw = tx.into_signed(signature).encoded_2718();
        let mut signed = pending;
        signed.state = "rejected".into();
        signed.completed_at = Some(now()); // Rejected bytes can still have been broadcast.
        signed.hash = Some(format!("{:#x}", keccak256(&raw)));
        signed.signed = Some(json!({"raw":format!("0x{}",hex::encode(raw))}));
        data.records.insert("signed".into(), signed);
        original.commit(data.clone()).unwrap();
        let bytes = fs::read(&path).unwrap();
        assert!(
            resume(&saved, &selected, &rpc, &database, path.clone(), [9; 32])
                .await
                .is_err()
        );
        assert_eq!(fs::read(&path).unwrap(), bytes);
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        chain.confirmed.store(true, Ordering::SeqCst);
        chain.wrong_receipt.store(true, Ordering::SeqCst);
        assert!(
            resume(&saved, &selected, &rpc, &database, path.clone(), [9; 32])
                .await
                .is_err()
        );
        chain.wrong_receipt.store(false, Ordering::SeqCst);
        chain.reorg.store(true, Ordering::SeqCst);
        assert!(
            resume(&saved, &selected, &rpc, &database, path.clone(), [9; 32])
                .await
                .is_err()
        );
        chain.reorg.store(false, Ordering::SeqCst);
        assert_eq!(fs::read(&path).unwrap(), bytes);
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        let next = resume(&saved, &selected, &rpc, &database, path.clone(), [9; 32])
            .await
            .unwrap();
        assert_eq!(next.data.identity, identity(&selected));
        assert_eq!(next.data.next_nonce, 7);
        assert_eq!(next.data.budgets, data.budgets);
        assert!(next.data.fee_notes.is_empty());
        assert_eq!(next.data.records["signed"].state, "confirmed");
        assert!(next.data.records["signed"].signed.is_none());
        assert_eq!(
            next.data.records["unsigned"].reason.as_deref(),
            Some("deployment_changed")
        );
        assert!(
            next.data
                .records
                .values()
                .all(|r| !r.needs_recovery() && r.request.is_none())
        );
        let archive = fs::read_dir(&root)
            .unwrap()
            .map(|e| e.unwrap().path())
            .find(|p| p.extension().is_some_and(|e| e == "bak"))
            .unwrap();
        assert_eq!(fs::read(&archive).unwrap(), bytes);
        let archived = Journal::open(archive, [9; 32], &identity(&saved))
            .unwrap()
            .unwrap();
        assert_eq!(archived.data.fee_notes, data.fee_notes);
        assert!(archived.data.records["signed"].signed.is_some());
        // Simulate a crash after journal commit, before the saved config update.
        let committed = fs::read(&path).unwrap();
        for config in [&saved, &selected] {
            let restarted = resume(config, &selected, &rpc, &database, path.clone(), [9; 32])
                .await
                .unwrap();
            assert_eq!(restarted.data.next_nonce, 7);
            assert_eq!(restarted.data.budgets, data.budgets);
            assert_eq!(fs::read(&path).unwrap(), committed);
            assert_eq!(fs::read_dir(&root).unwrap().count(), 2);
        }
        assert_eq!(fs::read(&path).unwrap(), committed);
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 0);
        // Starting, an unreadable journal is set aside with its exact bytes rather than refused.
        resume(&saved, &selected, &rpc, &database, path.clone(), [8; 32])
            .await
            .unwrap();
        let set_aside = fs::read_dir(&root)
            .unwrap()
            .map(|e| e.unwrap().path())
            .find(|p| p.to_string_lossy().contains("unresumed"))
            .unwrap();
        assert_eq!(fs::read(&set_aside).unwrap(), committed);
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 0);
        task.abort();
        fs::remove_dir_all(root).unwrap();
    }
}
