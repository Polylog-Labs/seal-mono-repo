//! The memo store of the hash-based pool (docs/hash-based/SPEC.md §4.13).
//!
//! Every relayed action binds `memoHash = keccak256(memo)` on chain; the 1,502-byte memo itself
//! (an X-Wing envelope to the receiver's viewing key) never goes on chain. This store keeps memos
//! by that hash and serves them to anyone: a receiver reads its own by hash, or reads the feed to
//! find its payments without saying which are its own.
//!
//! A memo is *backed* once an indexed `Transact` or `Consolidate` of the pool binds its hash, and
//! is then kept and listed in the feed. Until then it is *provisional*: it expires after
//! [`PROVISIONAL_SECONDS`], and at most [`MAX_PROVISIONAL`] wait at once. Memos of the actions this
//! relayer submits are stored when the action is mined, and promoted when its event is indexed.

use super::super::domain::relay::{MEMO_BYTES, check_memo};
use alloy::primitives::{B256, keccak256};
use anyhow::{Result, ensure};
use serde::Serialize;
use serde_json::{Value, json};
use std::sync::LazyLock;
use tokio::sync::watch;

pub const SCHEMA: &str = include_str!("../../migrations/030_memo_store.sql");
/// How long a memo no indexed event binds is kept: an hour, time for its action to be mined and
/// finalized.
pub const PROVISIONAL_SECONDS: u64 = 3_600;
/// Provisional memos kept at once, about 1.5 MB.
pub const MAX_PROVISIONAL: i64 = 1_000;
/// Counts this process's promotions, so a feed read waiting at the head wakes at once. A write by
/// another process sharing the database is seen when the wait ends.
static STORED: LazyLock<watch::Sender<u64>> = LazyLock::new(|| watch::channel(0).0);

/// Changes after each promotion of this process.
pub fn stored() -> watch::Receiver<u64> {
    STORED.subscribe()
}

/// Backed memos after a cursor, with their bytes: one page of the feed.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Feed {
    pub entries: Vec<FeedEntry>,
    /// The last sequence in `entries`, or the cursor read from when there are none.
    pub next: i64,
    pub has_more: bool,
    /// The newest sequence stored, so a reader can wait at the head without paging to it.
    pub head: i64,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FeedEntry {
    pub sequence: i64,
    pub memo_hash: B256,
    pub block: i64,
    /// Standard base64.
    pub memo: String,
}

/// What a `PUT` stored: whether the memo is backed, else when it expires.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stored {
    pub memo_hash: B256,
    pub backed: bool,
    pub expires_at: Option<u64>,
}

#[derive(Clone)]
pub struct Store {
    pub pool: deadpool_postgres::Pool,
}
impl Store {
    /// Whether the tables are this version's: 030 was applied.
    pub async fn current(&self) -> Result<bool> {
        Ok(self
            .pool
            .get()
            .await?
            .query_one(
                "SELECT to_regclass('seal_delivery.memos') IS NOT NULL
                   AND EXISTS(SELECT 1 FROM seal_delivery.state WHERE id AND version=2)",
                &[],
            )
            .await?
            .get(0))
    }
    pub async fn health(&self) -> Value {
        let result: Result<Value> = async {
            let ready = self.current().await?;
            let row = self
                .pool
                .get()
                .await?
                .query_one(
                    "SELECT total_bytes,max_bytes FROM seal_delivery.state WHERE id",
                    &[],
                )
                .await?;
            Ok(json!({"readable":ready,
                "writable":ready && (row.get::<_, i64>(0) as f64) < row.get::<_, i64>(1) as f64 * 0.9}))
        }
        .await;
        result.unwrap_or(json!({"readable":false,"writable":false}))
    }
    /// Stores `memo` under `memo_hash` after checking its length, format and hash. `backed` gives
    /// the block of an indexed event that binds it. A memo already stored is the same one: its
    /// bytes are fixed by its hash; a provisional one is promoted when `backed` is given.
    pub async fn put(
        &self,
        memo_hash: B256,
        memo: &[u8],
        backed: Option<u64>,
        now: u64,
    ) -> Result<Stored> {
        check_memo(memo, memo_hash)?;
        let mut client = self.pool.get().await?;
        let tx = client.transaction().await?;
        tx.batch_execute("SET LOCAL statement_timeout='5s'; SET LOCAL lock_timeout='3s'")
            .await?;
        // Holds the quota lock through commit so pagination never skips uncommitted sequences.
        let state = tx
            .query_one(
                "SELECT version,total_bytes,max_bytes FROM seal_delivery.state WHERE id FOR UPDATE",
                &[],
            )
            .await?;
        ensure!(state.get::<_, i32>(0) == 2, "Missing memo schema");
        let now_db = i64::try_from(now)?;
        tx.execute(
            "DELETE FROM seal_delivery.memos WHERE expires_at IS NOT NULL AND expires_at <= $1",
            &[&now_db],
        )
        .await?;
        let hash = memo_hash.as_slice();
        let existing = tx
            .query_opt(
                "SELECT expires_at FROM seal_delivery.memos WHERE memo_hash=$1",
                &[&hash],
            )
            .await?;
        let mut promoted = false;
        let stored = match (existing, backed) {
            (Some(row), Some(block)) if row.get::<_, Option<i64>>(0).is_some() => {
                tx.execute(
                    "UPDATE seal_delivery.memos SET expires_at=NULL, block=$2,
                       sequence=nextval('seal_delivery.memo_sequence') WHERE memo_hash=$1",
                    &[&hash, &i64::try_from(block)?],
                )
                .await?;
                promoted = true;
                None
            }
            (Some(row), _) => row.get::<_, Option<i64>>(0),
            (None, backed) => {
                let added = MEMO_BYTES as i64 + 256;
                ensure!(
                    state
                        .get::<_, i64>(1)
                        .checked_add(added)
                        .is_some_and(|n| n <= state.get::<_, i64>(2)),
                    "Memo storage limit reached"
                );
                let expires = match backed {
                    Some(_) => None,
                    None => {
                        let waiting: i64 = tx
                            .query_one(
                                "SELECT count(*) FROM seal_delivery.memos WHERE expires_at IS NOT NULL",
                                &[],
                            )
                            .await?
                            .get(0);
                        ensure!(waiting < MAX_PROVISIONAL, "Too many unconfirmed memos");
                        Some(now_db + PROVISIONAL_SECONDS as i64)
                    }
                };
                let block = backed.map(i64::try_from).transpose()?;
                tx.execute(
                    "INSERT INTO seal_delivery.memos(memo_hash,memo,stored_at,expires_at,block,sequence)
                     VALUES($1,$2,$3,$4,$5,
                       CASE WHEN $4::bigint IS NULL THEN nextval('seal_delivery.memo_sequence') END)",
                    &[&hash, &memo, &now_db, &expires, &block],
                )
                .await?;
                tx.execute(
                    "UPDATE seal_delivery.state SET total_bytes=total_bytes+$1 WHERE id",
                    &[&added],
                )
                .await?;
                promoted = backed.is_some();
                expires
            }
        };
        tx.commit().await?;
        if promoted {
            STORED.send_modify(|count| *count += 1);
        }
        Ok(Stored {
            memo_hash,
            backed: stored.is_none(),
            expires_at: stored.map(|at| at as u64),
        })
    }
    /// Promotes the provisional memos these indexed events bind, as `(memoHash, block)`. Returns
    /// how many were promoted.
    pub async fn promote(&self, bound: &[(B256, u64)]) -> Result<u64> {
        let mut promoted = 0;
        let client = self.pool.get().await?;
        for (hash, block) in bound {
            promoted += client
                .execute(
                    "UPDATE seal_delivery.memos SET expires_at=NULL, block=$2,
                       sequence=nextval('seal_delivery.memo_sequence')
                     WHERE memo_hash=$1 AND expires_at IS NOT NULL",
                    &[&hash.as_slice(), &i64::try_from(*block)?],
                )
                .await?;
        }
        if promoted > 0 {
            STORED.send_modify(|count| *count += 1);
        }
        Ok(promoted)
    }
    /// Deletes provisional memos past their time. Returns how many went.
    pub async fn expire(&self, now: u64) -> Result<u64> {
        let client = self.pool.get().await?;
        let gone = client
            .execute(
                "DELETE FROM seal_delivery.memos WHERE expires_at IS NOT NULL AND expires_at <= $1",
                &[&i64::try_from(now)?],
            )
            .await?;
        client
            .execute(
                "UPDATE seal_delivery.state SET total_bytes=(SELECT count(*) FROM seal_delivery.memos)*$1 WHERE id",
                &[&(MEMO_BYTES as i64 + 256)],
            )
            .await?;
        Ok(gone)
    }
    /// A memo by its hash, backed or provisional and unexpired.
    pub async fn get(&self, memo_hash: B256, now: u64) -> Result<Option<Vec<u8>>> {
        let row = self
            .pool
            .get()
            .await?
            .query_opt(
                "SELECT memo FROM seal_delivery.memos
                 WHERE memo_hash=$1 AND (expires_at IS NULL OR expires_at > $2)",
                &[&memo_hash.as_slice(), &i64::try_from(now)?],
            )
            .await?;
        let memo: Option<Vec<u8>> = row.map(|row| row.get(0));
        ensure!(
            memo.as_ref().is_none_or(|m| keccak256(m) == memo_hash),
            "Stored memo does not match its hash"
        );
        Ok(memo)
    }
    /// Every backed memo after `after`, oldest first, with its bytes.
    pub async fn feed(&self, after: i64, limit: i64) -> Result<Feed> {
        use base64::Engine as _;
        ensure!(
            (0..=9007199254740991).contains(&after) && (1..=500).contains(&limit),
            "Invalid pagination"
        );
        let client = self.pool.get().await?;
        let rows = client
            .query(
                "SELECT sequence,memo_hash,block,memo FROM seal_delivery.memos
                 WHERE sequence>$1 ORDER BY sequence LIMIT $2",
                &[&after, &(limit + 1)],
            )
            .await?;
        let head: i64 = client
            .query_one(
                "SELECT COALESCE(max(sequence),0) FROM seal_delivery.memos",
                &[],
            )
            .await?
            .get(0);
        let mut feed = Feed {
            entries: Vec::new(),
            next: after,
            has_more: rows.len() > limit as usize,
            head: 0,
        };
        for row in rows.iter().take(limit as usize) {
            feed.next = row.get(0);
            let hash: Vec<u8> = row.get(1);
            let memo: Vec<u8> = row.get(3);
            feed.entries.push(FeedEntry {
                sequence: feed.next,
                memo_hash: B256::try_from(hash.as_slice())?,
                block: row.get::<_, Option<i64>>(2).unwrap_or_default(),
                memo: base64::engine::general_purpose::STANDARD.encode(memo),
            });
        }
        feed.head = if feed.entries.is_empty() {
            head
        } else {
            head.max(feed.next)
        };
        Ok(feed)
    }
}

#[cfg(test)]
mod tests {
    use super::super::super::tests::postgres::Database;
    use super::*;

    fn memo(byte: u8) -> (B256, Vec<u8>) {
        let mut memo = vec![byte; MEMO_BYTES];
        memo[0] = 2;
        (keccak256(&memo), memo)
    }

    #[tokio::test]
    #[ignore = "Starts a disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
    async fn memos_are_provisional_until_an_event_backs_them() {
        let database = Database::start();
        let pool = database.pool();
        pool.get()
            .await
            .unwrap()
            .batch_execute(SCHEMA)
            .await
            .unwrap();
        let store = Store { pool };
        let (hash, bytes) = memo(7);
        let stored = store.put(hash, &bytes, None, 100).await.unwrap();
        assert!(!stored.backed && stored.expires_at == Some(100 + PROVISIONAL_SECONDS));
        assert_eq!(store.get(hash, 101).await.unwrap(), Some(bytes.clone()));
        assert!(store.feed(0, 10).await.unwrap().entries.is_empty());
        // A wrong hash and a wrong format are refused.
        assert!(store.put(B256::ZERO, &bytes, None, 100).await.is_err());
        let mut wrong = bytes.clone();
        wrong[0] = 3;
        assert!(
            store
                .put(keccak256(&wrong), &wrong, None, 100)
                .await
                .is_err()
        );
        assert_eq!(store.promote(&[(hash, 9)]).await.unwrap(), 1);
        let feed = store.feed(0, 10).await.unwrap();
        assert_eq!(feed.entries.len(), 1);
        assert_eq!(feed.entries[0].memo_hash, hash);
        // Backed memos never expire; provisional ones do.
        let (other, other_bytes) = memo(8);
        store.put(other, &other_bytes, None, 100).await.unwrap();
        assert_eq!(store.expire(100 + PROVISIONAL_SECONDS).await.unwrap(), 1);
        assert!(store.get(other, 0).await.unwrap().is_none());
        assert!(store.get(hash, u64::MAX >> 2).await.unwrap().is_some());
        let again = store.put(hash, &bytes, None, 200).await.unwrap();
        assert!(again.backed);
    }
}
