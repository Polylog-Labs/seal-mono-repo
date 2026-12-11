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
    match change(saved, selected, rpc, database, path.clone(), key, &target).await {
        Ok(journal) => Ok(journal),
        // A Sepolia executor moving pools never waits on its old journal: one this release cannot
        // read, or with transactions not yet final, is set aside and the executor starts afresh
        // at its chain nonce. Test ETH is the only thing at stake.
        Err(_) if selected.chain_id == 11155111 => afresh(path, key, target, selected, rpc).await,
        Err(error) => Err(error),
    }
}

/// Moves the saved pool's journal to the selected pool, keeping wallet nonce and spending.
async fn change(
    saved: &Config,
    selected: &Config,
    rpc: &Rpc,
    database: &deadpool_postgres::Pool,
    path: PathBuf,
    key: [u8; 32],
    target: &str,
) -> Result<Journal> {
    let mut journal = Journal::open(path, key, &identity(saved))?.context(StartupFailure(
        "The saved deployment's recovery journal is missing.",
    ))?;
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
    journal.change_deployment(next, target.into())?;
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
        assert!(
            change(
                &saved,
                &selected,
                &rpc,
                &database,
                path.clone(),
                [9; 32],
                &target
            )
            .await
            .is_err()
        );
        assert!(
            !path.exists(),
            "A missing saved journal cannot reset wallet accounting"
        );
        // Starting, a Sepolia executor whose journal is gone begins afresh at its pending nonce.
        let fresh = journal(&saved, &selected, &rpc, &database, path.clone(), [9; 32])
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
            change(
                &saved,
                &selected,
                &rpc,
                &database,
                path.clone(),
                [9; 32],
                &target
            )
            .await
            .is_err()
        );
        assert_eq!(fs::read(&path).unwrap(), bytes);
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        chain.confirmed.store(true, Ordering::SeqCst);
        chain.wrong_receipt.store(true, Ordering::SeqCst);
        assert!(
            change(
                &saved,
                &selected,
                &rpc,
                &database,
                path.clone(),
                [9; 32],
                &target
            )
            .await
            .is_err()
        );
        chain.wrong_receipt.store(false, Ordering::SeqCst);
        chain.reorg.store(true, Ordering::SeqCst);
        assert!(
            change(
                &saved,
                &selected,
                &rpc,
                &database,
                path.clone(),
                [9; 32],
                &target
            )
            .await
            .is_err()
        );
        chain.reorg.store(false, Ordering::SeqCst);
        assert_eq!(fs::read(&path).unwrap(), bytes);
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        let next = journal(&saved, &selected, &rpc, &database, path.clone(), [9; 32])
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
            let restarted = journal(config, &selected, &rpc, &database, path.clone(), [9; 32])
                .await
                .unwrap();
            assert_eq!(restarted.data.next_nonce, 7);
            assert_eq!(restarted.data.budgets, data.budgets);
            assert_eq!(fs::read(&path).unwrap(), committed);
            assert_eq!(fs::read_dir(&root).unwrap().count(), 2);
        }
        assert!(
            change(
                &saved,
                &selected,
                &rpc,
                &database,
                path.clone(),
                [8; 32],
                &target
            )
            .await
            .is_err()
        );
        assert_eq!(fs::read(&path).unwrap(), committed);
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 0);
        // Starting, an unreadable journal is set aside with its exact bytes rather than refused.
        journal(&saved, &selected, &rpc, &database, path.clone(), [8; 32])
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
