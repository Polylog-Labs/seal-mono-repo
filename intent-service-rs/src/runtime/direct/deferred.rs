//! Restore encrypted deferred work without replacing the executor's journal.

use super::super::super::{
    crypto,
    domain::relay::{self, Envelope},
    storage::journal,
    transport::{admission::AdmissionError, rpc::now},
};
use super::{Engine, Record, log, request_digest};
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::{collections::VecDeque, time::Duration};
use tokio::time::{self, Instant};
use zeroize::Zeroizing;

const SCAN_INTERVAL: Duration = Duration::from_secs(20 * 60);
const PAGE_SIZE: i64 = 32;

struct Deferred {
    id: String,
    deadline: i64,
    envelope: Option<Value>,
}

pub(super) struct Scan {
    cursor: Option<String>,
    rows: VecDeque<Deferred>,
    next_scan: Instant,
    checked: usize,
}

impl Scan {
    pub(super) fn new(at: Instant) -> Self {
        Self {
            cursor: Some(String::new()),
            rows: VecDeque::new(),
            next_scan: at + SCAN_INTERVAL,
            checked: 0,
        }
    }

    pub(super) fn active(&self) -> bool {
        self.cursor.is_some()
    }

    pub(super) fn start_if_due(&mut self, at: Instant) {
        if !self.active() && at >= self.next_scan {
            *self = Self::new(at);
        }
    }

    // One row per turn: the serialized signer still serves new submissions and
    // nonce recovery between imports, even when Neon contains a large backlog.
    pub(super) async fn step(&mut self, engine: &mut Engine) {
        let Some(cursor) = &self.cursor else { return };
        if self.rows.is_empty() {
            if self.checked == 0 {
                log("deferred database scan started", json!({}));
            }
            match time::timeout(Duration::from_secs(15), engine.deferred_page(cursor)).await {
                Ok(Ok(rows)) if rows.is_empty() => {
                    self.cursor = None;
                    log(
                        "deferred database scan complete",
                        json!({"checked":self.checked}),
                    );
                    return;
                }
                Ok(Ok(rows)) => self.rows = rows,
                _ => {
                    self.cursor = None;
                    log(
                        "deferred database scan delayed",
                        json!({"reason":"deferred_storage_unavailable"}),
                    );
                    return;
                }
            }
        }
        let row = self.rows.pop_front().unwrap();
        self.cursor = Some(row.id.clone());
        self.checked += 1;
        let id = row.id.clone();
        if let Err(error) = engine.recover_deferred(row).await {
            let reason = error
                .downcast_ref::<AdmissionError>()
                .unwrap_or(&AdmissionError::Unavailable);
            log(
                "deferred intent recovery delayed",
                json!({"intent":id,"reason":reason.to_string()}),
            );
            if matches!(
                reason,
                AdmissionError::Capacity | AdmissionError::StorageUnavailable
            ) {
                self.cursor = None;
                self.rows.clear();
            }
        }
    }
}

impl Engine {
    async fn deferred_page(&mut self, after: &str) -> Result<VecDeque<Deferred>> {
        self.ensure_database().await?;
        let config = &self.worker.config;
        let rows = self
            .worker
            .db
            .get()
            .await?
            .query(
                "SELECT id,deadline,CASE WHEN octet_length(envelope::text)<=$5 THEN envelope END
             FROM seal_deferred.intents
             WHERE chain_id=$1 AND lower(pool)=lower($2) AND lower(executor)=lower($3) AND id>$4
             ORDER BY id LIMIT $6",
                &[
                    &(config.chain_id as i64),
                    &config.pool.to_string(),
                    &config.executor.to_string(),
                    &after,
                    &(crate::transport::wire::MAX_BODY as i32),
                    &PAGE_SIZE,
                ],
            )
            .await?;
        Ok(rows
            .into_iter()
            .map(|row| Deferred {
                id: row.get(0),
                deadline: row.get(1),
                envelope: row.get(2),
            })
            .collect())
    }

    async fn recover_deferred(&mut self, row: Deferred) -> Result<()> {
        // The journal is authoritative for execution, rejection and nonce state.
        // Never reconstruct signed work or revive a completed/superseded request.
        if self.journal.data.records.contains_key(&row.id) {
            if self.journal.data.records[&row.id].state != "deferred" {
                self.remove_deferred(&row.id)
                    .await
                    .map_err(|_| AdmissionError::StorageUnavailable)?;
            } else if !self.journal.data.records[&row.id].remote {
                let mut next = self.journal.data.clone();
                next.records.get_mut(&row.id).unwrap().remote = true;
                self.journal
                    .commit(next)
                    .map_err(|_| AdmissionError::StorageUnavailable)?;
            }
            self.advance_saved(&row.id, true).await;
            return Ok(());
        }

        // The nullifiers it spends, read from the frame as admission read them.
        let recovered = (|| -> Result<_> {
            let envelope: Envelope =
                serde_json::from_value(row.envelope.ok_or(AdmissionError::Invalid)?)?;
            envelope.parts()?;
            let plaintext = Zeroizing::new(
                self.worker.submission_key.open_relay(
                    &self
                        .worker
                        .config
                        .aad(&crypto::fixed::<32>(&row.id)?, "intent"),
                    &envelope,
                )?,
            );
            let unframed = relay::unframe(&plaintext)?;
            let quote = &unframed.submission.quote;
            quote.authenticate_retry(&self.worker.config, &self.worker.quote_key)?;
            let deadline: u64 = quote.deadline.parse()?;
            ensure!(
                journal::id(&quote.id)? == row.id && u64::try_from(row.deadline)? == deadline,
                AdmissionError::Invalid
            );
            let deployment = relay::Deployment {
                chain_id: self.worker.config.chain_id,
                pool: self.worker.config.pool,
                relayer: self.worker.config.executor,
                convert_adapter: self.worker.config.convert_adapter,
            };
            let nullifiers: Vec<[u8; 32]> = relay::check(&unframed, &deployment, false)?
                .iter()
                .flat_map(relay::Checked::nullifiers)
                .filter(|n| !n.is_zero())
                .map(|n| n.0)
                .collect();
            let request = json!({"quote":quote,"envelope":envelope});
            Ok((nullifiers, request, deadline))
        })();
        let (nullifiers, request, deadline) = recovered.map_err(|_| AdmissionError::Invalid)?;
        ensure!(
            self.journal.data.records.len() < 10000
                && self
                    .journal
                    .data
                    .records
                    .values()
                    .filter(|r| r.completed_at.is_none())
                    .count()
                    < 1000,
            AdmissionError::Capacity
        );
        let operation = Record::operation_of(&request);
        let mut entry = Record {
            progress: None,
            digest: request_digest(&request)?,
            state: "deferred".into(),
            deadline,
            nullifiers: vec![],
            request: Some(request),
            signed: None,
            hash: None,
            reason: None,
            remote: true,
            completed_at: None,
            operation,
            follow_up: None,
        };
        if deadline <= now() {
            return self.finish(&row.id, entry, "expired").await;
        }
        if nullifiers.is_empty() {
            return self.finish(&row.id, entry, "invalid_intent").await;
        }
        entry.nullifiers = nullifiers
            .iter()
            .map(|n| self.worker.submission_key.mac(n))
            .collect();
        if self.journal.data.records.values().any(|existing| {
            existing.completed_at.is_none()
                && existing
                    .nullifiers
                    .iter()
                    .any(|n| entry.nullifiers.contains(n))
        }) {
            // Background recovery is not a newly authorized replacement. A
            // later user submission already in the journal retains its inputs.
            log(
                "deferred intent recovery delayed",
                json!({"intent":row.id,"reason":"inputs_reserved"}),
            );
            return Ok(());
        }
        match self.evaluate(&row.id, entry.clone()).await {
            Ok(()) => {
                log("deferred intent recovered", json!({"intent":row.id}));
                self.advance_saved(&row.id, false).await;
                Ok(())
            }
            Err(error)
                if matches!(
                    error.downcast_ref::<AdmissionError>(),
                    Some(AdmissionError::SimulationFailed(_))
                ) =>
            {
                self.finish(&row.id, entry, "simulation_failed").await
            }
            Err(error) => Err(error),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::super::super::{
        storage::journal::Journal,
        tests::{postgres::Database, support::config},
    };
    use super::super::{Direct, tests::engine_fixture};
    use super::*;
    use std::{fs, sync::atomic::Ordering};

    async fn request(engine: &Engine, expired: bool) -> Value {
        let config = &engine.worker.config;
        let mut quote = crate::tests::support::quote(config, &engine.worker.rpc, "transfer").await;
        if expired {
            quote.deadline = (now() - 1).to_string();
            quote.signature = crate::domain::quote::sign(
                &engine.worker.quote_key,
                &quote.signing_bytes().unwrap(),
            )
            .unwrap();
        }
        crate::tests::support::payload(config, &quote)
    }

    async fn insert(engine: &mut Engine, request: &Value) -> String {
        engine.ensure_database().await.unwrap();
        let id = journal::id(request["quote"]["id"].as_str().unwrap()).unwrap();
        let config = &engine.worker.config;
        engine.worker.db.get().await.unwrap().execute(
            "INSERT INTO seal_deferred.intents(id,chain_id,pool,executor,deadline,envelope,reason) VALUES($1,$2,$3,$4,$5,$6,'gas_limit')",
            &[&id, &(config.chain_id as i64), &config.pool.to_string(), &config.executor.to_string(), &request["quote"]["deadline"].as_str().unwrap().parse::<i64>().unwrap(), &request["envelope"]],
        ).await.unwrap();
        id
    }

    async fn drain(scan: &mut Scan, engine: &mut Engine) {
        for _ in 0..100 {
            if !scan.active() {
                return;
            }
            scan.step(engine).await;
        }
        panic!("Scan did not finish");
    }

    #[tokio::test]
    #[ignore = "Starts disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
    async fn neon_startup_loop_recovers_without_a_browser_submission() {
        let database = Database::start();
        let (mut engine, chain, server, root) = engine_fixture(config(), database.pool()).await;
        let request = request(&engine, false).await;
        let id = insert(&mut engine, &request).await;
        let capability = request["quote"]["id"].as_str().unwrap();
        let pool = engine.worker.db.clone();
        let (service, task) = Direct::start(engine.worker, engine.journal);
        let recovered = time::timeout(Duration::from_secs(10), async {
            loop {
                let status = service.status(capability).await.unwrap();
                if status["state"] == "broadcast" {
                    return status;
                }
                time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await;
        drop(service);
        task.await.unwrap();
        assert_eq!(recovered.unwrap()["state"], "broadcast");
        let sent = chain.sent_raw.lock().unwrap();
        assert!(!sent.is_empty());
        assert!(
            sent.iter().all(|raw| raw == &sent[0]),
            "A startup tick may only rebroadcast the same saved bytes"
        );
        drop(sent);
        let saved = Journal::load(root.join("journal.bin"), [9; 32], "test".into()).unwrap();
        assert_eq!(saved.data.records[&id].state, "broadcast");
        assert!(!saved.data.records[&id].remote);
        assert_eq!(saved.data.next_nonce, 1);
        pool.close();
        fs::remove_dir_all(root).unwrap();
        server.abort();
    }

    #[tokio::test]
    #[ignore = "Starts disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
    async fn neon_only_intent_executes_on_startup_and_retries_keep_original_ciphertext_and_nonce() {
        let database = Database::start();
        let (mut engine, chain, server, root) = engine_fixture(config(), database.pool()).await;
        let request = request(&engine, false).await;
        let id = insert(&mut engine, &request).await;
        let mut data = engine.journal.data.clone();
        data.next_nonce = 7;
        data.budgets
            .insert((now() / 86400).to_string(), "42".into());
        engine.journal.commit(data).unwrap();
        chain.latest_nonce.store(7, Ordering::SeqCst);
        engine.journal = Journal::load(root.join("journal.bin"), [9; 32], "test".into()).unwrap();
        let mut scan = Scan::new(Instant::now());
        drain(&mut scan, &mut engine).await;
        let signed = engine.journal.data.records[&id].signed.clone().unwrap();
        assert_eq!(engine.journal.data.records[&id].state, "broadcast");
        assert_eq!(signed["nonce"], 7);
        assert!(!engine.journal.data.records[&id].remote);
        assert_eq!(engine.journal.data.next_nonce, 8);
        let budgets = engine.journal.data.budgets.clone();
        let raw = signed["raw"].as_str().unwrap();
        // JSONB reordered the envelope's keys. The browser's original request
        // must remain an exact retry after the recovered record has been signed.
        assert_eq!(
            engine.submit(request.clone()).await.unwrap()["state"],
            "broadcast"
        );
        assert_eq!(engine.journal.data.next_nonce, 8);
        assert_eq!(engine.journal.data.budgets, budgets);
        assert!(
            chain
                .sent_raw
                .lock()
                .unwrap()
                .iter()
                .all(|sent| sent == raw)
        );

        // A stale remote copy cannot reopen a completed local record.
        chain.confirmed.store(true, Ordering::SeqCst);
        engine.advance(&id, true).await.unwrap();
        assert_eq!(engine.journal.data.records[&id].state, "confirmed");
        let broadcasts = chain.broadcasts.load(Ordering::SeqCst);
        insert(&mut engine, &request).await;
        drain(&mut Scan::new(Instant::now()), &mut engine).await;
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), broadcasts);
        assert_eq!(engine.journal.data.next_nonce, 8);
        assert_eq!(engine.journal.data.budgets, budgets);
        assert!(
            engine
                .worker
                .db
                .get()
                .await
                .unwrap()
                .query("SELECT id FROM seal_deferred.intents", &[])
                .await
                .unwrap()
                .is_empty()
        );
        engine.worker.db.close();
        fs::remove_dir_all(root).unwrap();
        server.abort();
    }

    #[tokio::test]
    #[ignore = "Starts disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
    async fn neon_scan_retries_transient_failures_at_twenty_minutes_and_preserves_local_work() {
        let database = Database::start();
        let (mut engine, chain, server, root) = engine_fixture(config(), database.pool()).await;
        let older = request(&engine, false).await;
        let id = insert(&mut engine, &older).await;
        let start = Instant::now();
        let mut scan = Scan::new(start);
        chain.simulation_unavailable.store(true, Ordering::SeqCst);
        drain(&mut scan, &mut engine).await;
        assert!(!engine.journal.data.records.contains_key(&id));
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 0);
        chain.simulation_unavailable.store(false, Ordering::SeqCst);
        scan.start_if_due(start + SCAN_INTERVAL - Duration::from_secs(1));
        assert!(!scan.active());
        scan.start_if_due(start + SCAN_INTERVAL);
        drain(&mut scan, &mut engine).await;
        assert_eq!(engine.journal.data.records[&id].state, "broadcast");

        // A background scan must not supersede a later user-authorized request.
        chain.confirmed.store(true, Ordering::SeqCst);
        chain.latest_nonce.store(1, Ordering::SeqCst);
        engine.advance(&id, true).await.unwrap();
        chain.confirmed.store(false, Ordering::SeqCst);
        engine.worker.config.daily_budget_wei = "1".into();
        let local = request(&engine, false).await;
        let local_id = journal::id(local["quote"]["id"].as_str().unwrap()).unwrap();
        assert_eq!(
            engine.submit(local.clone()).await.unwrap()["state"],
            "queued"
        );
        let remote = request(&engine, false).await;
        let remote_id = insert(&mut engine, &remote).await;
        drain(&mut Scan::new(Instant::now()), &mut engine).await;
        assert!(!engine.journal.data.records.contains_key(&remote_id));
        assert_eq!(engine.journal.data.records[&local_id].request, Some(local));
        assert!(
            engine.journal.data.records[&local_id]
                .completed_at
                .is_none()
        );
        engine.worker.db.close();
        fs::remove_dir_all(root).unwrap();
        server.abort();
    }

    #[tokio::test]
    #[ignore = "Starts disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
    async fn neon_scan_pages_past_bad_rows_expires_authenticated_intents_and_filters_identity() {
        let database = Database::start();
        let (mut engine, chain, server, root) = engine_fixture(config(), database.pool()).await;
        // More than one page of expired, authentic ciphertext must be retired.
        for _ in 0..PAGE_SIZE + 1 {
            let expired = request(&engine, true).await;
            insert(&mut engine, &expired).await;
        }
        let foreign = request(&engine, false).await;
        let foreign_id = insert(&mut engine, &foreign).await;
        let client = engine.worker.db.get().await.unwrap();
        client
            .execute(
                "UPDATE seal_deferred.intents SET chain_id=1 WHERE id=$1",
                &[&foreign_id],
            )
            .await
            .unwrap();
        client.execute("INSERT INTO seal_deferred.intents(id,chain_id,pool,executor,deadline,envelope,reason) VALUES($1,$2,$3,$4,0,'{}','invalid')",
            &[&"00".repeat(32), &(engine.worker.config.chain_id as i64), &engine.worker.config.pool.to_string(), &engine.worker.config.executor.to_string()]).await.unwrap();
        let valid = request(&engine, false).await;
        let valid_id = insert(&mut engine, &valid).await;
        let mut scan = Scan::new(Instant::now());
        drain(&mut scan, &mut engine).await;
        assert_eq!(scan.checked, PAGE_SIZE as usize + 3);
        assert_eq!(engine.journal.data.records[&valid_id].state, "broadcast");
        assert!(!engine.journal.data.records.contains_key(&foreign_id));
        assert_eq!(
            engine
                .journal
                .data
                .records
                .values()
                .filter(|r| r.reason.as_deref() == Some("expired"))
                .count(),
            PAGE_SIZE as usize + 1
        );
        assert_eq!(chain.broadcasts.load(Ordering::SeqCst), 1);
        assert_eq!(
            client
                .query("SELECT id FROM seal_deferred.intents", &[])
                .await
                .unwrap()
                .len(),
            2
        );
        engine.worker.db.close();
        fs::remove_dir_all(root).unwrap();
        server.abort();
    }

    #[test]
    fn scans_on_startup_and_every_twenty_minutes_without_overlapping() {
        let start = Instant::now();
        let mut scan = Scan::new(start);
        assert!(scan.active());
        scan.cursor = Some("in-progress".into());
        scan.start_if_due(start + SCAN_INTERVAL);
        assert_eq!(scan.cursor.as_deref(), Some("in-progress"));
        scan.cursor = None;
        scan.start_if_due(start + SCAN_INTERVAL - Duration::from_secs(1));
        assert!(!scan.active());
        scan.start_if_due(start + SCAN_INTERVAL);
        assert_eq!(scan.cursor.as_deref(), Some(""));
        scan.cursor = None;
        scan.start_if_due(start + SCAN_INTERVAL * 2 - Duration::from_secs(1));
        assert!(!scan.active());
        scan.start_if_due(start + SCAN_INTERVAL * 2);
        assert!(scan.active());
    }
}
