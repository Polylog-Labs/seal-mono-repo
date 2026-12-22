//! Inspect a stopped executor before a planned change or rollback. This is a
//! snapshot of the old writer, never a command to replace it or move funds.

use super::{
    Run, StartupFailure, ensure_no_pending_reset, executor_lock, load_selection, private_env,
};
use crate::{
    config::Config,
    runtime::{direct, postgres, restart},
    secret,
    storage::{db, journal::Journal},
    transport::rpc::{Head, Rpc, now, number},
};
use alloy::{
    primitives::{Address, B256},
    signers::local::Secp256k1Signer,
};
use anyhow::{Context, Result, ensure};
use serde_json::json;
use std::{
    env,
    net::SocketAddr,
    path::{Path, PathBuf},
};
use tokio::net::TcpListener;

/// Require the original writer to finish its own recovery. In particular, a
/// terminal status can retain signed bytes for late receipt reconciliation.
fn check_journal(journal: &Journal) -> Result<()> {
    ensure!(
        !journal.data.needs_original_deployment(),
        StartupFailure(
            "Finish batch, RFQ, nonce repair and consolidation recovery on the original deployment before handover."
        )
    );
    ensure!(
        !journal.data.records.values().any(|r| r.needs_recovery()),
        StartupFailure(
            "The original executor still has requests or signed transactions to reconcile. Resume it before handover."
        )
    );
    Ok(())
}

/// PostgreSQL may have accepted work that never made it to the journal.
/// Use a single snapshot of this executor's lane, without applying migrations.
async fn check_queue(pool: &deadpool_postgres::Pool, config: &Config) -> Result<()> {
    let mut client = pool.get().await?;
    let tx = client
        .build_transaction()
        .isolation_level(tokio_postgres::IsolationLevel::RepeatableRead)
        .read_only(true)
        .start()
        .await?;
    tx.batch_execute("SET LOCAL statement_timeout='5s'; SET LOCAL lock_timeout='3s'")
        .await?;
    let chain = i64::try_from(config.chain_id)?;
    let pool = config.pool.to_string().to_lowercase();
    let executor = config.executor.to_string().to_lowercase();
    let deferred = tx
        .query_opt(
            "SELECT 1 FROM seal_deferred.intents
             WHERE chain_id=$1 AND lower(pool)=$2 AND lower(executor)=$3 LIMIT 1",
            &[&chain, &pool, &executor],
        )
        .await?;
    ensure!(
        deferred.is_none(),
        StartupFailure("The original executor still has deferred requests.")
    );
    let client = tx.client();
    if db::table_exists(client, "seal_lanes", "reservations").await? {
        let held = tx
            .query_opt(
                "SELECT 1 FROM seal_lanes.reservations
                 WHERE chain_id=$1 AND lower(pool)=$2 AND lower(lane)=$3 AND expires_at>$4 LIMIT 1",
                &[&chain, &pool, &executor, &i64::try_from(now())?],
            )
            .await?;
        ensure!(
            held.is_none(),
            StartupFailure("The original executor still has live reservations.")
        );
    }
    // Batch tables are initialized together when the route first starts.
    // A partial schema cannot show that every slot and batch finished.
    let slots = db::table_exists(client, "seal_batch", "slots").await?;
    let batches = db::table_exists(client, "seal_batch", "batches").await?;
    ensure!(
        slots == batches,
        StartupFailure("Incomplete batch schema. Restore the original database before handover.")
    );
    ensure!(
        crate::batch::store::unfinished(client, Some(config))
            .await?
            .is_empty(),
        StartupFailure("Finish outstanding batch work with the original executor.")
    );
    tx.commit().await?;
    Ok(())
}

struct Nonces {
    finalized: u64,
    executor: u64,
    batch: u64,
}

/// A provider's pending nonce alone cannot establish finality. Compare both
/// signers at the same canonical blocks, then recheck both block hashes.
async fn nonces(
    rpc: &Rpc,
    head: &Head,
    executor: Address,
    batch: Address,
    saved: u64,
) -> Result<Nonces> {
    let block = rpc
        .request("eth_getBlockByNumber", json!(["finalized", false]))
        .await?;
    let finalized = number(&block["number"])?;
    let hash: B256 = serde_json::from_value(block["hash"].clone())?;
    ensure!(
        hash != B256::ZERO
            && head.hash.parse::<B256>()? != B256::ZERO
            && (finalized < head.number
                || (finalized == head.number && block["hash"] == head.hash)),
        "Invalid finality checkpoint"
    );
    let tag = format!("{finalized:#x}");
    let settled = async |address: Address| -> Result<u64> {
        let count = async |at| {
            number(
                &rpc.request("eth_getTransactionCount", json!([address, at]))
                    .await?,
            )
        };
        let latest = count(head.at()).await?;
        let confirmed = count(json!(tag)).await?;
        let pending = count(json!("pending")).await?;
        ensure!(
            confirmed == latest && latest == pending,
            StartupFailure(
                "The executor or batch signer has pending or unfinalized transactions. Wait and check again."
            )
        );
        Ok(latest)
    };
    let executor = settled(executor).await?;
    ensure!(
        saved == executor,
        StartupFailure(
            "The executor nonce and journal disagree. Reconcile the original writer before handover."
        )
    );
    let batch = settled(batch).await?;
    let canonical = rpc
        .request("eth_getBlockByNumber", json!([tag, false]))
        .await?;
    ensure!(
        canonical["hash"] == block["hash"] && number(&canonical["number"])? == finalized,
        "Finalized block changed"
    );
    rpc.canonical(head).await?;
    Ok(Nonces {
        finalized,
        executor,
        batch,
    })
}

/// Require an explicit private environment. Neither ambient credentials nor
/// a new empty journal can stand in for missing evidence from this instance.
pub async fn check_handover(root: &Path, env_file: &Path) -> Result<()> {
    let values = private_env(env_file)?;
    for name in [
        "SEAL_RELAYER_CONFIG",
        "SEAL_EXECUTOR_PRIVATE_KEY",
        "SEAL_JOURNAL_KEY",
        "SEAL_JOURNAL_PATH",
        "SEAL_DATABASE_URL",
        "SEAL_BIND",
        "SEAL_RPC_URL",
    ] {
        ensure!(
            values
                .get(name)
                .is_some_and(|s| !s.is_empty() && env::var(name).as_ref().ok() == Some(s)),
            StartupFailure(
                "Select the complete original private service environment for check-handover."
            )
        );
    }
    let (saved, config) = load_selection(root)?;
    ensure!(
        saved.pool == config.pool,
        StartupFailure("Select the original deployment before checking a handover.")
    );
    let lock = executor_lock(&config)?;
    lock.try_lock().context(StartupFailure(
        "Stop the original executor and disable automatic restart before checking handover.",
    ))?;
    let bind: SocketAddr = values["SEAL_BIND"].parse()?;
    ensure!(
        bind.ip().is_loopback() && bind.port() >= 1024,
        "Invalid service bind address"
    );
    let _port = TcpListener::bind(bind)
        .await
        .context(StartupFailure("The original service port is still in use."))?;
    ensure_no_pending_reset()?;
    let signer: Secp256k1Signer = values["SEAL_EXECUTOR_PRIVATE_KEY"].parse()?;
    ensure!(
        signer.address() == config.executor,
        StartupFailure("Executor key mismatch.")
    );
    let batch = direct::batch_signer(&signer)?.address();
    let journal = Journal::open(
        PathBuf::from(&values["SEAL_JOURNAL_PATH"]),
        secret("SEAL_JOURNAL_KEY")?,
        &restart::identity(&config),
    )
    .context(StartupFailure(
        "Cannot authenticate the original recovery journal.",
    ))?
    .context(StartupFailure(
        "Restore the original recovery journal before handover.",
    ))?;
    check_journal(&journal)?;
    let rpc = Rpc::new()?;
    if matches!(config.chain_id, 1 | 8453) {
        let run = Run::selected(root)?;
        run.require_rehearsal_rpc(rpc.url())?;
        run.check_fork(&rpc).await?;
    }
    let head = rpc.head(&config).await.context(StartupFailure(
        "Cannot verify the current chain and head for handover.",
    ))?;
    rpc.verify_deployment(&config, &head)
        .await
        .context(StartupFailure("Cannot verify the original deployment."))?;
    // Never prepare or start a cluster selected by the calling shell.
    let mut _database = None;
    if let Some(directory) = values
        .get(postgres::OWNED_VARIABLE)
        .filter(|d| !d.is_empty())
    {
        let directory = Path::new(directory);
        ensure!(
            directory.join("ready").is_file(),
            StartupFailure("Restore the original PostgreSQL directory before handover.")
        );
        let cluster = postgres::Cluster::at(directory)?;
        ensure!(
            cluster.url()? == values["SEAL_DATABASE_URL"]
                && values
                    .get(postgres::CA_VARIABLE)
                    .map(Path::new)
                    .is_some_and(|ca| ca == cluster.certificate()),
            StartupFailure("The local PostgreSQL settings do not match the original environment.")
        );
        if !cluster.running() {
            _database = Some(postgres::Running::start(cluster)?);
        }
    }
    let db = db::lazy_pool(&values["SEAL_DATABASE_URL"])?;
    check_queue(&db, &config)
        .await
        .context("Cannot check the original executor queue")?;
    let counts = nonces(&rpc, &head, config.executor, batch, journal.data.next_nonce).await?;
    println!(
        "{}",
        json!({
            "chainId": config.chain_id, "pool": config.pool, "executor": config.executor,
            "batchSigner": batch, "block": head.number, "finalizedBlock": counts.finalized,
            "executorNonce": counts.executor, "batchNonce": counts.batch,
        })
    );
    Ok(())
}

#[cfg(test)]
mod tests;
