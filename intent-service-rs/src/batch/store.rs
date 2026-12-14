//! Where batch slots and batches persist: the service's PostgreSQL (`migrations/040_batch.sql`),
//! scoped to this chain, pool and executor, so a restart resumes every queued slot and the batch
//! in flight. Each live slot locks its nullifiers (`seal_batch.locks`); a slot that settles, is
//! skipped, released or expires lets them go.

use super::{Batch, Slot};
use crate::{config::Config, transport::admission::AdmissionError};
use alloy::primitives::{Address, B256};
use anyhow::{Result, ensure};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

#[derive(Clone)]
pub enum Store {
    Postgres {
        db: deadpool_postgres::Pool,
        scope: Scope,
        ready: Arc<AtomicBool>,
    },
    /// The same rules in memory, for the engine's tests.
    #[cfg(test)]
    Memory(Arc<std::sync::Mutex<Memory>>),
}

#[derive(Clone)]
pub struct Scope {
    chain_id: i64,
    pool: String,
    executor: String,
}

#[cfg(test)]
#[derive(Default)]
pub struct Memory {
    pub slots: std::collections::BTreeMap<String, (Slot, Vec<u8>, Vec<u8>)>,
    pub locks: std::collections::BTreeMap<B256, String>,
    pub batches: std::collections::BTreeMap<String, (bool, Batch)>,
    pub gas: std::collections::BTreeMap<(String, u64), alloy::primitives::U256>,
}

/// Executors with work that still needs the original pool. Reset removes all
/// lanes. A deployment change only retires one. Read without installing tables
/// so this also works before the first batch and on a separate transfer database.
pub(crate) async fn unfinished(
    client: &tokio_postgres::Client,
    lane: Option<&Config>,
) -> Result<std::collections::BTreeSet<String>> {
    let mut pending = std::collections::BTreeSet::new();
    let chain = lane.map(|c| c.chain_id as i64);
    let pool = lane.map(|c| lower(c.pool));
    let executor = lane.map(|c| lower(c.executor));
    // The engine can still learn the outcome of a certified, released slot.
    // Closing the batch is a separate write after recording the last slot.
    for (table, query) in [
        (
            "slots",
            "SELECT DISTINCT lower(executor) FROM seal_batch.slots
             WHERE ($1::bigint IS NULL OR (chain_id=$1 AND lower(pool)=$2 AND lower(executor)=$3))
               AND (status IN ('queued','aggregating','settling')
                    OR (status='released' AND (record->>'certified')::boolean IS TRUE))",
        ),
        (
            "batches",
            "SELECT DISTINCT lower(executor) FROM seal_batch.batches
             WHERE ($1::bigint IS NULL OR (chain_id=$1 AND lower(pool)=$2 AND lower(executor)=$3))
               AND open",
        ),
    ] {
        if crate::storage::db::table_exists(client, "seal_batch", table).await? {
            for row in client.query(query, &[&chain, &pool, &executor]).await? {
                pending.insert(row.try_get(0)?);
            }
        }
    }
    Ok(pending)
}

fn lock_key(pool: &str, nullifier: &B256) -> String {
    format!("{pool}:{nullifier:#x}")
}

impl Store {
    pub fn postgres(db: deadpool_postgres::Pool, config: &Config) -> Self {
        Self::Postgres {
            db,
            scope: Scope {
                chain_id: config.chain_id as i64,
                pool: lower(config.pool),
                executor: lower(config.executor),
            },
            ready: Arc::default(),
        }
    }
    #[cfg(test)]
    pub fn memory() -> Self {
        Self::Memory(Arc::default())
    }

    async fn client(&self) -> Result<deadpool_postgres::Object> {
        let (db, ready) = match self {
            Self::Postgres { db, ready, .. } => (db, ready),
            #[cfg(test)]
            Self::Memory(_) => unreachable!(),
        };
        let client = db.get().await?;
        if !ready.load(Ordering::SeqCst) {
            client
                .batch_execute(include_str!("../../migrations/040_batch.sql"))
                .await?;
            ready.store(true, Ordering::SeqCst);
        }
        Ok(client)
    }

    /// Saves a new slot, its proof and memo, and locks its nullifiers. A slot of the same ID
    /// already saved is returned instead, unchanged. A nullifier another live slot holds refuses
    /// it with `InputsReserved`.
    pub async fn admit(&self, slot: &Slot, proof: &[u8], memo: &[u8]) -> Result<Option<Slot>> {
        ensure!(slot.status.live(), "A new slot is queued");
        match self {
            Self::Postgres { scope, .. } => {
                let mut client = self.client().await?;
                let tx = client.transaction().await?;
                if let Some(row) = tx
                    .query_opt(
                        "SELECT record FROM seal_batch.slots WHERE id=$1 AND chain_id=$2 AND lower(pool)=$3 AND lower(executor)=$4",
                        &[&slot.id, &scope.chain_id, &scope.pool, &scope.executor],
                    )
                    .await?
                {
                    return Ok(Some(serde_json::from_value(row.get(0))?));
                }
                tx.execute(
                    "INSERT INTO seal_batch.slots(id,chain_id,pool,executor,status,record,proof,memo,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)",
                    &[&slot.id, &scope.chain_id, &scope.pool, &scope.executor, &slot.status.name(),
                      &serde_json::to_value(slot)?, &proof, &memo, &(crate::transport::rpc::now() as i64)],
                )
                .await?;
                for nullifier in &slot.nullifiers {
                    let taken = tx
                        .execute(
                            "INSERT INTO seal_batch.locks(key,slot) VALUES($1,$2) ON CONFLICT DO NOTHING",
                            &[&lock_key(&scope.pool, nullifier), &slot.id],
                        )
                        .await?;
                    ensure!(taken == 1, AdmissionError::InputsReserved);
                }
                tx.commit().await?;
                Ok(None)
            }
            #[cfg(test)]
            Self::Memory(memory) => {
                let mut memory = memory.lock().unwrap();
                if let Some((saved, _, _)) = memory.slots.get(&slot.id) {
                    return Ok(Some(saved.clone()));
                }
                ensure!(
                    slot.nullifiers
                        .iter()
                        .all(|n| !memory.locks.contains_key(n)),
                    AdmissionError::InputsReserved
                );
                for n in slot.nullifiers {
                    memory.locks.insert(n, slot.id.clone());
                }
                memory.slots.insert(
                    slot.id.clone(),
                    (slot.clone(), proof.to_vec(), memo.to_vec()),
                );
                Ok(None)
            }
        }
    }

    /// Saves a slot's new status; one no longer live releases its nullifiers.
    pub async fn update(&self, slot: &Slot) -> Result<()> {
        match self {
            Self::Postgres { .. } => {
                let mut client = self.client().await?;
                let tx = client.transaction().await?;
                tx.execute(
                    "UPDATE seal_batch.slots SET status=$2,record=$3,updated_at=$4 WHERE id=$1",
                    &[
                        &slot.id,
                        &slot.status.name(),
                        &serde_json::to_value(slot)?,
                        &(crate::transport::rpc::now() as i64),
                    ],
                )
                .await?;
                if !slot.status.live() {
                    tx.execute("DELETE FROM seal_batch.locks WHERE slot=$1", &[&slot.id])
                        .await?;
                }
                tx.commit().await?;
                Ok(())
            }
            #[cfg(test)]
            Self::Memory(memory) => {
                let mut memory = memory.lock().unwrap();
                if let Some(entry) = memory.slots.get_mut(&slot.id) {
                    entry.0 = slot.clone();
                }
                if !slot.status.live() {
                    memory.locks.retain(|_, owner| *owner != slot.id);
                }
                Ok(())
            }
        }
    }

    /// Slots saved since `since`, live ones whenever saved: the statuses served at startup.
    pub async fn slots(&self, since: u64) -> Result<Vec<Slot>> {
        match self {
            Self::Postgres { scope, .. } => {
                let client = self.client().await?;
                let rows = client
                    .query(
                        "SELECT record FROM seal_batch.slots WHERE chain_id=$1 AND lower(pool)=$2 AND lower(executor)=$3 AND (updated_at>=$4 OR status IN ('queued','aggregating','settling'))",
                        &[&scope.chain_id, &scope.pool, &scope.executor, &(since as i64)],
                    )
                    .await?;
                rows.iter()
                    .map(|row| Ok(serde_json::from_value(row.get(0))?))
                    .collect()
            }
            #[cfg(test)]
            Self::Memory(memory) => Ok(memory
                .lock()
                .unwrap()
                .slots
                .values()
                .map(|(slot, _, _)| slot.clone())
                .collect()),
        }
    }

    /// The slot saved under `id`, if any.
    pub async fn get(&self, id: &str) -> Result<Option<Slot>> {
        match self {
            Self::Postgres { scope, .. } => {
                let client = self.client().await?;
                let row = client
                    .query_opt(
                        "SELECT record FROM seal_batch.slots WHERE id=$1 AND chain_id=$2 AND lower(pool)=$3 AND lower(executor)=$4",
                        &[&id, &scope.chain_id, &scope.pool, &scope.executor],
                    )
                    .await?;
                row.map(|row| Ok(serde_json::from_value(row.get(0))?))
                    .transpose()
            }
            #[cfg(test)]
            Self::Memory(memory) => Ok(memory
                .lock()
                .unwrap()
                .slots
                .get(id)
                .map(|(slot, _, _)| slot.clone())),
        }
    }

    /// Whether a live slot holds one of `nullifiers`.
    pub async fn reserved(&self, nullifiers: &[B256]) -> Result<bool> {
        match self {
            Self::Postgres { scope, .. } => {
                let client = self.client().await?;
                let keys: Vec<String> = nullifiers
                    .iter()
                    .map(|n| lock_key(&scope.pool, n))
                    .collect();
                let row = client
                    .query_one(
                        "SELECT count(*) FROM seal_batch.locks WHERE key = ANY($1)",
                        &[&keys],
                    )
                    .await?;
                Ok(row.get::<_, i64>(0) > 0)
            }
            #[cfg(test)]
            Self::Memory(memory) => {
                let memory = memory.lock().unwrap();
                Ok(nullifiers.iter().any(|n| memory.locks.contains_key(n)))
            }
        }
    }

    /// The slots still holding their nullifiers.
    pub async fn live(&self) -> Result<Vec<Slot>> {
        match self {
            Self::Postgres { scope, .. } => {
                let client = self.client().await?;
                let rows = client
                    .query(
                        "SELECT record FROM seal_batch.slots WHERE chain_id=$1 AND lower(pool)=$2 AND lower(executor)=$3 AND status IN ('queued','aggregating','settling')",
                        &[&scope.chain_id, &scope.pool, &scope.executor],
                    )
                    .await?;
                rows.iter()
                    .map(|row| Ok(serde_json::from_value(row.get(0))?))
                    .collect()
            }
            #[cfg(test)]
            Self::Memory(memory) => Ok(memory
                .lock()
                .unwrap()
                .slots
                .values()
                .filter(|(slot, _, _)| slot.status.live())
                .map(|(slot, _, _)| slot.clone())
                .collect()),
        }
    }

    /// The slots released after their batch was certified, still watched (`Slot::certified`).
    pub async fn certified(&self) -> Result<Vec<Slot>> {
        match self {
            Self::Postgres { scope, .. } => {
                let client = self.client().await?;
                let rows = client
                    .query(
                        "SELECT record FROM seal_batch.slots WHERE chain_id=$1 AND lower(pool)=$2 AND lower(executor)=$3 AND status='released' AND (record->>'certified')::boolean IS TRUE",
                        &[&scope.chain_id, &scope.pool, &scope.executor],
                    )
                    .await?;
                rows.iter()
                    .map(|row| Ok(serde_json::from_value(row.get(0))?))
                    .collect()
            }
            #[cfg(test)]
            Self::Memory(memory) => Ok(memory
                .lock()
                .unwrap()
                .slots
                .values()
                .filter(|(slot, _, _)| slot.status == super::Status::Released && slot.certified)
                .map(|(slot, _, _)| slot.clone())
                .collect()),
        }
    }

    /// The proofs and memos of `ids`, in that order.
    pub async fn payloads(&self, ids: &[String]) -> Result<Vec<(Vec<u8>, Vec<u8>)>> {
        match self {
            Self::Postgres { .. } => {
                let client = self.client().await?;
                let mut out = Vec::with_capacity(ids.len());
                for id in ids {
                    let row = client
                        .query_one("SELECT proof,memo FROM seal_batch.slots WHERE id=$1", &[id])
                        .await?;
                    out.push((row.get(0), row.get(1)));
                }
                Ok(out)
            }
            #[cfg(test)]
            Self::Memory(memory) => {
                let memory = memory.lock().unwrap();
                ids.iter()
                    .map(|id| {
                        let (_, proof, memo) = memory
                            .slots
                            .get(id)
                            .ok_or_else(|| anyhow::anyhow!("Missing slot"))?;
                        Ok((proof.clone(), memo.clone()))
                    })
                    .collect()
            }
        }
    }

    /// The batch not yet done, if any.
    pub async fn open_batch(&self) -> Result<Option<Batch>> {
        match self {
            Self::Postgres { scope, .. } => {
                let client = self.client().await?;
                let row = client
                    .query_opt(
                        "SELECT record FROM seal_batch.batches WHERE open AND chain_id=$1 AND lower(pool)=$2 AND lower(executor)=$3 ORDER BY updated_at LIMIT 1",
                        &[&scope.chain_id, &scope.pool, &scope.executor],
                    )
                    .await?;
                row.map(|row| Ok(serde_json::from_value(row.get(0))?))
                    .transpose()
            }
            #[cfg(test)]
            Self::Memory(memory) => Ok(memory
                .lock()
                .unwrap()
                .batches
                .values()
                .find(|(open, _)| *open)
                .map(|(_, batch)| batch.clone())),
        }
    }

    /// Saves a batch. At most one is open per chain, pool and executor: saving a second refuses.
    pub async fn save_batch(&self, batch: &Batch) -> Result<()> {
        let open = batch.stage != super::Stage::Done;
        match self {
            Self::Postgres { scope, .. } => {
                self.client()
                    .await?
                    .execute(
                        "INSERT INTO seal_batch.batches(id,chain_id,pool,executor,open,record,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7)
                         ON CONFLICT(id) DO UPDATE SET open=excluded.open,record=excluded.record,updated_at=excluded.updated_at",
                        &[&batch.id, &scope.chain_id, &scope.pool, &scope.executor, &open,
                          &serde_json::to_value(batch)?, &(crate::transport::rpc::now() as i64)],
                    )
                    .await?;
                Ok(())
            }
            #[cfg(test)]
            Self::Memory(memory) => {
                let mut memory = memory.lock().unwrap();
                ensure!(
                    !open
                        || memory
                            .batches
                            .iter()
                            .all(|(id, (other, _))| !*other || *id == batch.id),
                    "Another batch is open"
                );
                memory
                    .batches
                    .insert(batch.id.clone(), (open, batch.clone()));
                Ok(())
            }
        }
    }

    /// Saves the median base fee of `bucket` (`batch::gas`) for `source`.
    pub async fn save_gas(
        &self,
        source: &str,
        bucket: u64,
        median: alloy::primitives::U256,
    ) -> Result<()> {
        match self {
            Self::Postgres { scope, .. } => {
                self.client()
                    .await?
                    .execute(
                        "INSERT INTO seal_batch.gas(chain_id,source,bucket,median_wei) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
                        &[&scope.chain_id, &source, &(bucket as i64), &median.to_string()],
                    )
                    .await?;
                Ok(())
            }
            #[cfg(test)]
            Self::Memory(memory) => {
                memory
                    .lock()
                    .unwrap()
                    .gas
                    .entry((source.to_owned(), bucket))
                    .or_insert(median);
                Ok(())
            }
        }
    }

    /// The saved median base fees of `source` from `since` (a bucket) on.
    pub async fn gas(
        &self,
        source: &str,
        since: u64,
    ) -> Result<std::collections::BTreeMap<u64, alloy::primitives::U256>> {
        match self {
            Self::Postgres { scope, .. } => {
                let rows = self
                    .client()
                    .await?
                    .query(
                        "SELECT bucket,median_wei FROM seal_batch.gas WHERE chain_id=$1 AND source=$2 AND bucket>=$3",
                        &[&scope.chain_id, &source, &(since as i64)],
                    )
                    .await?;
                rows.iter()
                    .map(|row| {
                        let bucket: i64 = row.get(0);
                        let median: String = row.get(1);
                        Ok((u64::try_from(bucket)?, median.parse()?))
                    })
                    .collect()
            }
            #[cfg(test)]
            Self::Memory(memory) => Ok(memory
                .lock()
                .unwrap()
                .gas
                .iter()
                .filter(|((s, bucket), _)| s == source && *bucket >= since)
                .map(|((_, bucket), median)| (*bucket, *median))
                .collect()),
        }
    }
}

fn lower(address: Address) -> String {
    format!("{address:#x}")
}
