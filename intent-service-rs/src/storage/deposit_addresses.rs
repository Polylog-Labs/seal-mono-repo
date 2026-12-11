//! The deposit addresses this relayer watches (`migrations/031_deposits.sql`), in the main
//! database, so every executor lane sharing it watches one list and a restart keeps it.
//!
//! An address is registered with its terms only. Who registered it is not stored with it: each
//! client's registrations are counted per UTC day in a table of their own, which holds no
//! address, and its times are kept to the hour, not the second it was registered. Lanes take due
//! addresses with `FOR UPDATE SKIP LOCKED`, so no two read or sweep one address at once.
//!
//! The list cannot be held full (#354): an address that never received funds is watched for
//! `unfundedHours` after its last registration, and when the list is full the unfunded address
//! registered first is dropped to make room. Renewing an address does not make it newer. Only
//! funded addresses, watched for `expireDays`, fill the list for good.

use crate::{
    config::{DepositSweeps, uint},
    domain::deposit_address::{State, Terms},
};
use alloy::primitives::{Address, B256, U256};
use anyhow::{Context, Result};
use deadpool_postgres::Pool;
use serde_json::{Value, json};

pub const SCHEMA: &str = include_str!("../../migrations/031_deposits.sql");
/// An expired address's status stays readable this long, then the row is deleted.
pub const KEEP_EXPIRED_SECONDS: u64 = 7 * 86_400;
/// Held while a registration counts and inserts, so concurrent ones never pass a limit together.
const REGISTRATION_LOCK: i64 = 73_495_261_019;

/// The deployment a watch list belongs to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Scope {
    pub chain_id: u64,
    pub factory: Address,
}

/// One watched address, and what the watcher last saw of it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Watched {
    pub address: Address,
    pub terms: Terms,
    pub state: State,
    pub expires_at: u64,
    pub next_check_at: u64,
    pub amount: Option<U256>,
    pub fee: Option<U256>,
    pub transaction_hash: Option<B256>,
    pub sent_at: Option<u64>,
    pub by_relayer: Option<bool>,
    pub sweeps: u32,
    pub attempts: u32,
    pub reason: Option<String>,
    /// When it was first registered, to the hour.
    pub registered_at: u64,
    /// When funds were first seen in it.
    pub funded_at: Option<u64>,
    /// The first block its funders are looked for in.
    pub from_block: u64,
}

impl Watched {
    /// The status the app reads (`GET /relay/deposit-addresses/{address}`).
    pub fn status(&self) -> Value {
        let mut status = json!({
            "address": self.address,
            "state": self.state.name(),
            "expiresAt": self.expires_at,
            "funded": self.funded_at.is_some(),
            "sweeps": self.sweeps,
        });
        // What waits, and what this relayer swept: never what someone else swept, which it did
        // not see.
        let known = matches!(
            self.state,
            State::Received | State::Sweeping | State::Failed
        ) || (self.state == State::Swept && self.by_relayer == Some(true));
        if known {
            if let Some(amount) = self.amount {
                status["amount"] = json!(amount.to_string());
            }
            if let Some(fee) = self.fee {
                status["fee"] = json!(fee.to_string());
            }
        }
        if matches!(self.state, State::Sweeping | State::Swept)
            && let Some(hash) = self.transaction_hash
            && self.by_relayer != Some(false)
        {
            status["transactionHash"] = json!(hash);
        }
        if self.state == State::Swept {
            status["sweptBy"] = json!(if self.by_relayer == Some(true) {
                "relayer"
            } else {
                "other"
            });
        }
        if let Some(reason) = &self.reason
            && self.state != State::Swept
        {
            status["reason"] = json!(reason);
        }
        status
    }
}

/// Why a registration was refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refused {
    /// This client registered `perClientPerDay` new addresses today.
    ClientLimit,
    /// `maxWatched` addresses are watched already.
    Full,
}

/// Registers `address` with `terms`, or renews its watch: either way it is watched from `now`
/// for `unfundedHours` while it has never been funded, `expireDays` once it has, and checked at
/// once. A renewal counts against no limit. A new address counts against the client's day, when
/// the client is known (`None` for Tor clients without a circuit, who share one identity), and
/// against `maxWatched`; when the list is full, the unfunded address registered first is dropped
/// for it. `from_block` is where screening starts looking for its funders.
#[allow(clippy::too_many_arguments)]
pub async fn register(
    pool: &Pool,
    scope: Scope,
    address: Address,
    terms: &Terms,
    client: Option<&[u8]>,
    limits: &DepositSweeps,
    from_block: u64,
    now: u64,
) -> Result<Result<Watched, Refused>> {
    let (chain, factory) = keys(scope)?;
    let unfunded = i64::try_from(expiry(now, unfunded_seconds(limits)))?;
    let funded = i64::try_from(expiry(now, funded_seconds(limits)))?;
    let now_i = i64::try_from(now)?;
    let hour = i64::try_from(now / 3_600 * 3_600)?;
    let from_block = i64::try_from(from_block)?;
    let day = i64::try_from(now / 86_400)?;
    let mut db = pool.get().await.context("deposit addresses unavailable")?;
    let tx = db.transaction().await?;
    tx.batch_execute("SET LOCAL statement_timeout='5s'; SET LOCAL lock_timeout='3s'")
        .await?;
    tx.execute("SELECT pg_advisory_xact_lock($1)", &[&REGISTRATION_LOCK])
        .await?;
    // A renewal of an address still watched keeps everything the watcher saw.
    let renewed = tx
        .query_opt(
            &format!(
                "UPDATE seal_deposit_addresses.watched SET
                   expires_at=GREATEST(expires_at,CASE WHEN funded_at IS NULL THEN $4::bigint ELSE $5::bigint END),
                   next_check_at=LEAST(next_check_at,$6),from_block=LEAST(from_block,$7::bigint)
                 WHERE chain_id=$1 AND factory=$2 AND address=$3 AND expires_at>$6 RETURNING {COLUMNS}"
            ),
            &[
                &chain,
                &factory,
                &address.as_slice(),
                &unfunded,
                &funded,
                &now_i,
                &from_block,
            ],
        )
        .await?;
    if let Some(row) = renewed {
        tx.commit().await?;
        return Ok(Ok(watched(&row)?));
    }
    // An expired row of this address is replaced: it registers as new.
    tx.execute(
        "DELETE FROM seal_deposit_addresses.watched WHERE chain_id=$1 AND factory=$2 AND address=$3",
        &[&chain, &factory, &address.as_slice()],
    )
    .await?;
    if let Some(client) = client {
        tx.execute(
            "DELETE FROM seal_deposit_addresses.clients WHERE day<$1",
            &[&day],
        )
        .await?;
        let counted = tx
            .query_opt(
                "INSERT INTO seal_deposit_addresses.clients(client,day,registrations) VALUES($1,$2,1)
                 ON CONFLICT(client,day) DO UPDATE SET registrations=clients.registrations+1
                 WHERE clients.registrations<$3 RETURNING registrations",
                &[
                    &client,
                    &day,
                    &i32::try_from(limits.per_client_per_day)?,
                ],
            )
            .await?;
        if counted.is_none() {
            return Ok(Err(Refused::ClientLimit));
        }
    }
    let active: i64 = tx
        .query_one(
            "SELECT count(*) FROM seal_deposit_addresses.watched WHERE chain_id=$1 AND factory=$2 AND expires_at>$3",
            &[&chain, &factory, &now_i],
        )
        .await?
        .get(0);
    if active >= i64::from(limits.max_watched) {
        // Room is made by the unfunded address registered first; funded ones stay.
        let evicted = tx
            .execute(
                "DELETE FROM seal_deposit_addresses.watched WHERE chain_id=$1 AND factory=$2 AND address=(
                   SELECT address FROM seal_deposit_addresses.watched
                   WHERE chain_id=$1 AND factory=$2 AND expires_at>$3 AND funded_at IS NULL AND state='watching'
                   ORDER BY registered_at,address LIMIT 1)",
                &[&chain, &factory, &now_i],
            )
            .await?;
        if evicted == 0 {
            return Ok(Err(Refused::Full));
        }
    }
    let row = tx
        .query_one(
            &format!(
                "INSERT INTO seal_deposit_addresses.watched(chain_id,factory,address,terms,state,expires_at,next_check_at,registered_at,from_block)
                 VALUES($1,$2,$3,$4,'watching',$5,$6,$7,$8) RETURNING {COLUMNS}"
            ),
            &[
                &chain,
                &factory,
                &address.as_slice(),
                &serde_json::to_value(terms)?,
                &unfunded,
                &now_i,
                &hour,
                &from_block,
            ],
        )
        .await?;
    tx.commit().await?;
    Ok(Ok(watched(&row)?))
}

/// The watched address, expired or not, while its row is kept.
pub async fn get(pool: &Pool, scope: Scope, address: Address) -> Result<Option<Watched>> {
    let (chain, factory) = keys(scope)?;
    let db = pool.get().await.context("deposit addresses unavailable")?;
    db.query_opt(
        &format!(
            "SELECT {COLUMNS} FROM seal_deposit_addresses.watched WHERE chain_id=$1 AND factory=$2 AND address=$3"
        ),
        &[&chain, &factory, &address.as_slice()],
    )
    .await?
    .map(|row| watched(&row))
    .transpose()
}

/// Up to `limit` unexpired addresses due for a check at `now`, soonest first. Each is leased for
/// `lease` seconds, so another lane, or this one after a crash, takes it only once that passes.
pub async fn due(
    pool: &Pool,
    scope: Scope,
    now: u64,
    limit: i64,
    lease: u64,
) -> Result<Vec<Watched>> {
    let (chain, factory) = keys(scope)?;
    let now_i = i64::try_from(now)?;
    let db = pool.get().await.context("deposit addresses unavailable")?;
    let rows = db
        .query(
            &format!(
                "WITH next AS (SELECT address FROM seal_deposit_addresses.watched
                   WHERE chain_id=$1 AND factory=$2 AND expires_at>$3 AND next_check_at<=$3
                   ORDER BY next_check_at LIMIT $4 FOR UPDATE SKIP LOCKED)
                 UPDATE seal_deposit_addresses.watched w SET next_check_at=$5 FROM next
                 WHERE w.chain_id=$1 AND w.factory=$2 AND w.address=next.address RETURNING {}",
                COLUMNS
                    .split(',')
                    .map(|column| format!("w.{column}"))
                    .collect::<Vec<_>>()
                    .join(",")
            ),
            &[
                &chain,
                &factory,
                &now_i,
                &limit,
                &i64::try_from(now + lease)?,
            ],
        )
        .await?;
    let mut watched_rows = rows.iter().map(watched).collect::<Result<Vec<_>>>()?;
    watched_rows.sort_by_key(|row| row.address);
    Ok(watched_rows)
}

/// Saves what the watcher found. Only the watcher's own fields change: a registration that renewed
/// the address meanwhile keeps its later expiry, and the first funding is never forgotten.
pub async fn save(pool: &Pool, scope: Scope, row: &Watched) -> Result<()> {
    let (chain, factory) = keys(scope)?;
    let db = pool.get().await.context("deposit addresses unavailable")?;
    db.execute(
        "UPDATE seal_deposit_addresses.watched SET state=$4,next_check_at=$5,amount=$6,fee=$7,transaction_hash=$8,
           sent_at=$9,by_relayer=$10,sweeps=$11,attempts=$12,reason=$13,
           funded_at=COALESCE(funded_at,$14),expires_at=GREATEST(expires_at,$15)
         WHERE chain_id=$1 AND factory=$2 AND address=$3",
        &[
            &chain,
            &factory,
            &row.address.as_slice(),
            &row.state.name(),
            &i64::try_from(row.next_check_at)?,
            &row.amount.map(|amount| amount.to_string()),
            &row.fee.map(|fee| fee.to_string()),
            &row.transaction_hash.map(|hash| hash.to_vec()),
            &row.sent_at.map(i64::try_from).transpose()?,
            &row.by_relayer,
            &i32::try_from(row.sweeps)?,
            &i32::try_from(row.attempts)?,
            &row.reason,
            &row.funded_at.map(i64::try_from).transpose()?,
            &i64::try_from(row.expires_at)?,
        ],
    )
    .await?;
    Ok(())
}

/// Deletes addresses expired more than `KEEP_EXPIRED_SECONDS` ago, and past days' client counts.
/// Returns how many addresses it deleted.
pub async fn prune(pool: &Pool, scope: Scope, now: u64) -> Result<u64> {
    let (chain, factory) = keys(scope)?;
    let db = pool.get().await.context("deposit addresses unavailable")?;
    let deleted = db
        .execute(
            "DELETE FROM seal_deposit_addresses.watched WHERE chain_id=$1 AND factory=$2 AND expires_at<=$3",
            &[
                &chain,
                &factory,
                &i64::try_from(now.saturating_sub(KEEP_EXPIRED_SECONDS))?,
            ],
        )
        .await?;
    db.execute(
        "DELETE FROM seal_deposit_addresses.clients WHERE day<$1",
        &[&i64::try_from(now / 86_400)?],
    )
    .await?;
    Ok(deleted)
}

/// Addresses watched now.
#[cfg(test)]
pub async fn active(pool: &Pool, scope: Scope, now: u64) -> Result<u64> {
    let (chain, factory) = keys(scope)?;
    let db = pool.get().await.context("deposit addresses unavailable")?;
    let count: i64 = db
        .query_one(
            "SELECT count(*) FROM seal_deposit_addresses.watched WHERE chain_id=$1 AND factory=$2 AND expires_at>$3",
            &[&chain, &factory, &i64::try_from(now)?],
        )
        .await?
        .get(0);
    Ok(count.try_into()?)
}

/// When an address registered or funded at `now` stops being watched: `seconds` on, rounded up to
/// the hour, so the stored time does not say to the second when it was registered.
pub fn expiry(now: u64, seconds: u64) -> u64 {
    (now + seconds).div_ceil(3_600) * 3_600
}
/// How long an address that never received funds is watched.
pub fn unfunded_seconds(limits: &DepositSweeps) -> u64 {
    u64::from(limits.unfunded_hours) * 3_600
}
/// How long a funded address is watched.
pub fn funded_seconds(limits: &DepositSweeps) -> u64 {
    u64::from(limits.expire_days) * 86_400
}

const COLUMNS: &str = "address,terms,state,expires_at,next_check_at,amount,fee,transaction_hash,sent_at,by_relayer,sweeps,attempts,reason,registered_at,funded_at,from_block";

fn keys(scope: Scope) -> Result<(i64, Vec<u8>)> {
    Ok((i64::try_from(scope.chain_id)?, scope.factory.to_vec()))
}

fn watched(row: &tokio_postgres::Row) -> Result<Watched> {
    let number = |value: Option<String>| value.as_deref().map(uint).transpose();
    let unsigned = |value: i64| u64::try_from(value).context("Invalid stored time");
    Ok(Watched {
        address: Address::try_from(row.get::<_, &[u8]>(0)).context("Invalid stored address")?,
        terms: serde_json::from_value(row.get(1)).context("Invalid stored terms")?,
        state: State::parse(row.get(2)).context("Invalid stored state")?,
        expires_at: unsigned(row.get(3))?,
        next_check_at: unsigned(row.get(4))?,
        amount: number(row.get(5))?,
        fee: number(row.get(6))?,
        transaction_hash: row
            .get::<_, Option<&[u8]>>(7)
            .map(B256::try_from)
            .transpose()
            .context("Invalid stored hash")?,
        sent_at: row.get::<_, Option<i64>>(8).map(unsigned).transpose()?,
        by_relayer: row.get(9),
        sweeps: u32::try_from(row.get::<_, i32>(10))?,
        attempts: u32::try_from(row.get::<_, i32>(11))?,
        reason: row.get(12),
        registered_at: unsigned(row.get(13))?,
        funded_at: row.get::<_, Option<i64>>(14).map(unsigned).transpose()?,
        from_block: unsigned(row.get(15))?,
    })
}
