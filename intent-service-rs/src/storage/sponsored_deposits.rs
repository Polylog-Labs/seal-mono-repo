//! Sponsored deposits this relayer accepted (`seal_deposit_addresses.sponsored`,
//! `migrations/031_deposits.sql`), in the main database so every lane sharing it sees one queue.
//!
//! One row per owner and adapter nonce: a request reserves its `(owner, nonce)`. Another request
//! with that nonce conflicts while the first may still execute; the exact same request (the same
//! EIP-712 digest) is answered with the job already there. A job that failed or expired frees its
//! nonce for a new request.

use crate::{
    config::uint,
    domain::deposit::{Request, Submission},
};
use alloy::primitives::{Address, B256, U256};
use anyhow::{Context, Result};
use deadpool_postgres::Pool;
use serde_json::{Value, json};

/// Where a job stands.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum State {
    /// Accepted; its transaction waits for the executor.
    Queued,
    /// Its transaction was sent and waits for its receipt.
    Sent,
    /// Mined: the note exists.
    Confirmed,
    /// Its transaction reverted, or would: `reason` names the contract error.
    Failed,
    /// Its deadline passed before it could be sent.
    Expired,
}
impl State {
    pub fn name(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Sent => "sent",
            Self::Confirmed => "confirmed",
            Self::Failed => "failed",
            Self::Expired => "expired",
        }
    }
    pub fn parse(name: &str) -> Option<Self> {
        [
            Self::Queued,
            Self::Sent,
            Self::Confirmed,
            Self::Failed,
            Self::Expired,
        ]
        .into_iter()
        .find(|state| state.name() == name)
    }
    /// Whether the job still holds its nonce.
    pub fn live(self) -> bool {
        matches!(self, Self::Queued | Self::Sent | Self::Confirmed)
    }
}

/// The adapter a queue belongs to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Scope {
    pub chain_id: u64,
    pub adapter: Address,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Job {
    pub id: B256,
    pub submission: Submission,
    pub fee: U256,
    pub state: State,
    pub deadline: u64,
    pub next_check_at: u64,
    pub transaction_hash: Option<B256>,
    pub sent_at: Option<u64>,
    pub reason: Option<String>,
}
impl Job {
    pub fn request(&self) -> &Request {
        &self.submission.request
    }
    /// `POST /relay/deposits` and `GET /relay/deposits/{id}`.
    pub fn status(&self) -> Value {
        let mut status = json!({
            "id": self.id,
            "status": self.state.name(),
            "fee": self.fee.to_string(),
        });
        if let Some(hash) = self.transaction_hash {
            status["transactionHash"] = json!(hash);
        }
        if let Some(reason) = &self.reason {
            status["reason"] = json!(reason);
        }
        status
    }
}

/// Why a job was not stored.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Reserved {
    /// Stored now: the job, leased to the caller that sends it.
    Job(Box<Job>),
    /// The exact request was there already: the job, which its sender or the runner carries on.
    Held(Box<Job>),
    /// Another request holds the owner's nonce.
    Conflict,
}

/// How long a job is leased to whoever took it: the request that stored it, or a runner round.
pub const LEASE_SECONDS: u64 = 120;

const COLUMNS: &str =
    "id,submission,fee,state,deadline,next_check_at,transaction_hash,sent_at,reason";

fn keys(scope: Scope) -> Result<(i64, Vec<u8>)> {
    Ok((i64::try_from(scope.chain_id)?, scope.adapter.to_vec()))
}

fn job(row: &tokio_postgres::Row) -> Result<Job> {
    let unsigned = |value: i64| u64::try_from(value).context("Invalid stored time");
    Ok(Job {
        id: B256::try_from(row.get::<_, &[u8]>(0)).context("Invalid stored id")?,
        submission: serde_json::from_value(row.get(1)).context("Invalid stored request")?,
        fee: uint(row.get(2))?,
        state: State::parse(row.get(3)).context("Invalid stored state")?,
        deadline: unsigned(row.get(4))?,
        next_check_at: unsigned(row.get(5))?,
        transaction_hash: row
            .get::<_, Option<&[u8]>>(6)
            .map(B256::try_from)
            .transpose()
            .context("Invalid stored hash")?,
        sent_at: row.get::<_, Option<i64>>(7).map(unsigned).transpose()?,
        reason: row.get(8),
    })
}

/// Reserves the request's `(owner, nonce)` for a new job `queued` at `fee`, or answers the job
/// already there for this exact request. A job that failed or expired gives its nonce up.
pub async fn reserve(
    pool: &Pool,
    scope: Scope,
    id: B256,
    submission: &Submission,
    fee: U256,
    deadline: u64,
    now: u64,
) -> Result<Reserved> {
    let (chain, adapter) = keys(scope)?;
    let request = &submission.request;
    let mut db = pool.get().await.context("deposits unavailable")?;
    let tx = db.transaction().await?;
    tx.batch_execute("SET LOCAL statement_timeout='5s'; SET LOCAL lock_timeout='3s'")
        .await?;
    let held = tx
        .query_opt(
            &format!(
                "SELECT {COLUMNS} FROM seal_deposit_addresses.sponsored
                 WHERE chain_id=$1 AND adapter=$2 AND owner=$3 AND nonce=$4 FOR UPDATE"
            ),
            &[&chain, &adapter, &request.owner.as_slice(), &request.nonce],
        )
        .await?
        .map(|row| job(&row))
        .transpose()?;
    if let Some(held) = held {
        if held.id == id {
            return Ok(Reserved::Held(Box::new(held)));
        }
        if held.state.live() {
            return Ok(Reserved::Conflict);
        }
        tx.execute(
            "DELETE FROM seal_deposit_addresses.sponsored WHERE chain_id=$1 AND adapter=$2 AND owner=$3 AND nonce=$4",
            &[&chain, &adapter, &request.owner.as_slice(), &request.nonce],
        )
        .await?;
    }
    let now_i = i64::try_from(now)?;
    let row = tx
        .query_one(
            &format!(
                "INSERT INTO seal_deposit_addresses.sponsored(chain_id,adapter,owner,nonce,id,submission,fee,state,deadline,next_check_at,created_at)
                 VALUES($1,$2,$3,$4,$5,$6,$7,'queued',$8,$10,$9) RETURNING {COLUMNS}"
            ),
            &[
                &chain,
                &adapter,
                &request.owner.as_slice(),
                &request.nonce,
                &id.as_slice(),
                &serde_json::to_value(submission)?,
                &fee.to_string(),
                &i64::try_from(deadline)?,
                &now_i,
                // The caller sends it at once: the runner takes it only if that send never saved.
                &i64::try_from(now + LEASE_SECONDS)?,
            ],
        )
        .await?;
    tx.commit().await?;
    Ok(Reserved::Job(Box::new(job(&row)?)))
}

/// The job with this id, in any state.
pub async fn get(pool: &Pool, scope: Scope, id: B256) -> Result<Option<Job>> {
    let (chain, adapter) = keys(scope)?;
    let db = pool.get().await.context("deposits unavailable")?;
    db.query_opt(
        &format!(
            "SELECT {COLUMNS} FROM seal_deposit_addresses.sponsored WHERE chain_id=$1 AND adapter=$2 AND id=$3"
        ),
        &[&chain, &adapter, &id.as_slice()],
    )
    .await?
    .map(|row| job(&row))
    .transpose()
}

/// Up to `limit` queued or sent jobs due at `now`, each leased for `lease` seconds.
pub async fn due(pool: &Pool, scope: Scope, now: u64, limit: i64, lease: u64) -> Result<Vec<Job>> {
    let (chain, adapter) = keys(scope)?;
    let db = pool.get().await.context("deposits unavailable")?;
    let rows = db
        .query(
            &format!(
                "WITH next AS (SELECT owner,nonce FROM seal_deposit_addresses.sponsored
                   WHERE chain_id=$1 AND adapter=$2 AND state IN ('queued','sent') AND next_check_at<=$3
                   ORDER BY next_check_at LIMIT $4 FOR UPDATE SKIP LOCKED)
                 UPDATE seal_deposit_addresses.sponsored s SET next_check_at=$5 FROM next
                 WHERE s.chain_id=$1 AND s.adapter=$2 AND s.owner=next.owner AND s.nonce=next.nonce
                 RETURNING {}",
                COLUMNS
                    .split(',')
                    .map(|column| format!("s.{column}"))
                    .collect::<Vec<_>>()
                    .join(",")
            ),
            &[
                &chain,
                &adapter,
                &i64::try_from(now)?,
                &limit,
                &i64::try_from(now + lease)?,
            ],
        )
        .await?;
    rows.iter().map(job).collect()
}

/// Saves a job's progress.
pub async fn save(pool: &Pool, scope: Scope, job: &Job) -> Result<()> {
    let (chain, adapter) = keys(scope)?;
    let db = pool.get().await.context("deposits unavailable")?;
    db.execute(
        "UPDATE seal_deposit_addresses.sponsored SET state=$4,next_check_at=$5,transaction_hash=$6,sent_at=$7,reason=$8,fee=$9
         WHERE chain_id=$1 AND adapter=$2 AND id=$3",
        &[
            &chain,
            &adapter,
            &job.id.as_slice(),
            &job.state.name(),
            &i64::try_from(job.next_check_at)?,
            &job.transaction_hash.map(|hash| hash.to_vec()),
            &job.sent_at.map(i64::try_from).transpose()?,
            &job.reason,
            &job.fee.to_string(),
        ],
    )
    .await?;
    Ok(())
}

/// Deletes jobs that ended more than a week ago.
pub async fn prune(pool: &Pool, scope: Scope, now: u64) -> Result<u64> {
    let (chain, adapter) = keys(scope)?;
    let db = pool.get().await.context("deposits unavailable")?;
    Ok(db
        .execute(
            "DELETE FROM seal_deposit_addresses.sponsored WHERE chain_id=$1 AND adapter=$2
               AND state NOT IN ('queued','sent') AND deadline<$3",
            &[
                &chain,
                &adapter,
                &i64::try_from(now.saturating_sub(super::deposit_addresses::KEEP_EXPIRED_SECONDS))?,
            ],
        )
        .await?)
}
