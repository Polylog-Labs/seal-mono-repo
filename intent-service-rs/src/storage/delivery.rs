//! The memo store of the hash-based pool (docs/hash-based/SPEC.md §4.13).
//!
//! Every relayed action binds `memoHash = keccak256(memo)` on chain; the 1,502-byte memo itself
//! (an X-Wing envelope to the receiver's viewing key) never goes on chain. This store keeps memos
//! by that hash and serves them to anyone: a receiver reads its own by hash, or reads the feed to
//! find its payments without saying which are its own.
//!
//! A memo is *backed* once an indexed `Transact` or `Consolidate` of the pool binds its hash, and
//! is then kept and listed in the feed. Until then it is *provisional*: it expires after
//! [`PROVISIONAL_SECONDS`]. Memos of the actions this relayer submits are stored when the action is
//! mined, and promoted when its event is indexed; nothing but the storage limit bounds them. Of
//! the memos anyone uploads at most [`MAX_PROVISIONAL`] wait at once: a new upload drops the
//! oldest, so uploads nothing binds can neither fill the store nor refuse a payment's memo
//! (#379). The API also bounds each client's (`transport::api`).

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
/// Uploaded memos kept provisional at once, about 1.5 MB.
pub const MAX_PROVISIONAL: i64 = 1_000;
/// Hashes per query when the memo store looks for the provisional memos a history promotes.
const PROMOTE_CHUNK: usize = 1_000;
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
    /// The oldest uploads dropped to make room for this one.
    #[serde(skip)]
    pub evicted: u64,
}

/// Why a memo is stored, which decides how long it is kept and whether it counts against the
/// upload quota.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Source {
    /// An indexed event at this block binds it: backed at once.
    Bound(u64),
    /// This relayer submitted the action that binds it and saw it mined: provisional, outside the
    /// upload quota, and never dropped for an upload.
    Relayed,
    /// Anyone's upload: provisional, one of at most [`MAX_PROVISIONAL`].
    Uploaded,
}

#[derive(Clone)]
pub struct Store {
    pub pool: deadpool_postgres::Pool,
}
impl Store {
    /// Whether the tables are this version's: 030 was applied, with the `relayed` column.
    pub async fn current(&self) -> Result<bool> {
        Ok(self
            .pool
            .get()
            .await?
            .query_one(
                "SELECT to_regclass('seal_delivery.memos') IS NOT NULL
                   AND EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('seal_delivery.memos')
                     AND attname='relayed' AND NOT attisdropped)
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
    /// Stores `memo` under `memo_hash` after checking its length, format and hash, as `source`
    /// says. A memo already stored is the same one: its bytes are fixed by its hash; a provisional
    /// one is promoted when an event binds it, and kept out of the upload quota once this relayer
    /// relayed it.
    pub async fn put(
        &self,
        memo_hash: B256,
        memo: &[u8],
        source: Source,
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
        let mut evicted = 0;
        let stored = match (existing, source) {
            (Some(row), Source::Bound(block)) if row.get::<_, Option<i64>>(0).is_some() => {
                tx.execute(
                    "UPDATE seal_delivery.memos SET expires_at=NULL, block=$2,
                       sequence=nextval('seal_delivery.memo_sequence') WHERE memo_hash=$1",
                    &[&hash, &i64::try_from(block)?],
                )
                .await?;
                promoted = true;
                None
            }
            (Some(row), Source::Relayed) if row.get::<_, Option<i64>>(0).is_some() => {
                tx.execute(
                    "UPDATE seal_delivery.memos SET relayed=true WHERE memo_hash=$1",
                    &[&hash],
                )
                .await?;
                row.get::<_, Option<i64>>(0)
            }
            (Some(row), _) => row.get::<_, Option<i64>>(0),
            (None, source) => {
                let added = MEMO_BYTES as i64 + 256;
                if source == Source::Uploaded {
                    // The oldest uploads make room, never a relayed or backed memo.
                    let waiting: i64 = tx
                        .query_one(
                            "SELECT count(*) FROM seal_delivery.memos
                             WHERE expires_at IS NOT NULL AND NOT relayed",
                            &[],
                        )
                        .await?
                        .get(0);
                    if waiting >= MAX_PROVISIONAL {
                        evicted = tx
                            .execute(
                                "DELETE FROM seal_delivery.memos
                                 WHERE expires_at IS NOT NULL AND NOT relayed AND memo_hash IN (
                                   SELECT memo_hash FROM seal_delivery.memos
                                   WHERE expires_at IS NOT NULL AND NOT relayed
                                   ORDER BY stored_at, memo_hash LIMIT $1)",
                                &[&(waiting - MAX_PROVISIONAL + 1)],
                            )
                            .await?;
                    }
                }
                let freed = i64::try_from(evicted)? * added;
                ensure!(
                    state
                        .get::<_, i64>(1)
                        .checked_sub(freed)
                        .and_then(|n| n.checked_add(added))
                        .is_some_and(|n| n <= state.get::<_, i64>(2)),
                    "Memo storage limit reached"
                );
                let (expires, block) = match source {
                    Source::Bound(block) => (None, Some(i64::try_from(block)?)),
                    Source::Relayed | Source::Uploaded => {
                        (Some(now_db + PROVISIONAL_SECONDS as i64), None)
                    }
                };
                tx.execute(
                    "INSERT INTO seal_delivery.memos(memo_hash,memo,stored_at,expires_at,block,sequence,relayed)
                     VALUES($1,$2,$3,$4,$5,
                       CASE WHEN $4::bigint IS NULL THEN nextval('seal_delivery.memo_sequence') END,$6)",
                    &[&hash, &memo, &now_db, &expires, &block, &(source == Source::Relayed)],
                )
                .await?;
                tx.execute(
                    "UPDATE seal_delivery.state SET total_bytes=GREATEST(total_bytes-$2,0)+$1 WHERE id",
                    &[&added, &freed],
                )
                .await?;
                promoted = block.is_some();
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
            evicted,
        })
    }
    /// Promotes the provisional memos these indexed events bind, as `(memoHash, block)`, in their
    /// order. Returns how many were promoted. A restart hands over every memo hash since the pool's
    /// first block, so the provisional ones are looked up a chunk at a time.
    pub async fn promote(&self, bound: &[(B256, u64)]) -> Result<u64> {
        let mut promoted = 0;
        let client = self.pool.get().await?;
        for chunk in bound.chunks(PROMOTE_CHUNK) {
            let hashes: Vec<&[u8]> = chunk.iter().map(|(hash, _)| hash.as_slice()).collect();
            let waiting: std::collections::HashSet<Vec<u8>> = client
                .query(
                    "SELECT memo_hash FROM seal_delivery.memos
                     WHERE expires_at IS NOT NULL AND memo_hash=ANY($1)",
                    &[&hashes],
                )
                .await?
                .iter()
                .map(|row| row.get(0))
                .collect();
            for (hash, block) in chunk {
                if !waiting.contains(hash.as_slice()) {
                    continue;
                }
                promoted += client
                    .execute(
                        "UPDATE seal_delivery.memos SET expires_at=NULL, block=$2,
                           sequence=nextval('seal_delivery.memo_sequence')
                         WHERE memo_hash=$1 AND expires_at IS NOT NULL",
                        &[&hash.as_slice(), &i64::try_from(*block)?],
                    )
                    .await?;
            }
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
        let stored = store
            .put(hash, &bytes, Source::Uploaded, 100)
            .await
            .unwrap();
        assert!(!stored.backed && stored.expires_at == Some(100 + PROVISIONAL_SECONDS));
        assert_eq!(store.get(hash, 101).await.unwrap(), Some(bytes.clone()));
        assert!(store.feed(0, 10).await.unwrap().entries.is_empty());
        // A wrong hash and a wrong format are refused.
        assert!(
            store
                .put(B256::ZERO, &bytes, Source::Uploaded, 100)
                .await
                .is_err()
        );
        let mut wrong = bytes.clone();
        wrong[0] = 3;
        assert!(
            store
                .put(keccak256(&wrong), &wrong, Source::Uploaded, 100)
                .await
                .is_err()
        );
        assert_eq!(store.promote(&[(hash, 9)]).await.unwrap(), 1);
        let feed = store.feed(0, 10).await.unwrap();
        assert_eq!(feed.entries.len(), 1);
        assert_eq!(feed.entries[0].memo_hash, hash);
        // Backed memos never expire; provisional ones do.
        let (other, other_bytes) = memo(8);
        store
            .put(other, &other_bytes, Source::Uploaded, 100)
            .await
            .unwrap();
        assert_eq!(store.expire(100 + PROVISIONAL_SECONDS).await.unwrap(), 1);
        assert!(store.get(other, 0).await.unwrap().is_none());
        assert!(store.get(hash, u64::MAX >> 2).await.unwrap().is_some());
        let again = store
            .put(hash, &bytes, Source::Uploaded, 200)
            .await
            .unwrap();
        assert!(again.backed);
    }

    /// A memo that is not `memo(byte)`'s: `n` in its bytes.
    fn junk(n: u64) -> (B256, Vec<u8>) {
        let mut memo = vec![0; MEMO_BYTES];
        memo[0] = 2;
        memo[1..9].copy_from_slice(&n.to_be_bytes());
        (keccak256(&memo), memo)
    }

    async fn count(store: &Store, filter: &str) -> i64 {
        let query = format!("SELECT count(*) FROM seal_delivery.memos WHERE {filter}");
        store
            .pool
            .get()
            .await
            .unwrap()
            .query_one(&query, &[])
            .await
            .unwrap()
            .get(0)
    }

    #[tokio::test]
    #[ignore = "Starts a disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
    async fn junk_uploads_never_refuse_a_relayed_memo_or_the_next_upload() {
        let database = Database::start();
        let pool = database.pool();
        pool.get()
            .await
            .unwrap()
            .batch_execute(SCHEMA)
            .await
            .unwrap();
        let store = Store { pool };
        // Anyone fills the uploads' room with well-formed memos no event will ever bind (#379).
        for n in 0..MAX_PROVISIONAL as u64 {
            let (hash, bytes) = junk(n);
            let stored = store
                .put(hash, &bytes, Source::Uploaded, 100 + n)
                .await
                .unwrap();
            assert_eq!(stored.evicted, 0);
        }
        // A memo of an action this relayer submitted is stored all the same, and evicts nothing.
        let (relayed, relayed_bytes) = memo(7);
        let stored = store
            .put(relayed, &relayed_bytes, Source::Relayed, 2_000)
            .await
            .unwrap();
        assert!(!stored.backed && stored.evicted == 0);
        assert_eq!(
            count(&store, "expires_at IS NOT NULL").await,
            MAX_PROVISIONAL + 1
        );
        // The next upload drops the oldest upload, not the relayed memo.
        let (upload, upload_bytes) = memo(8);
        let stored = store
            .put(upload, &upload_bytes, Source::Uploaded, 2_000)
            .await
            .unwrap();
        assert!(!stored.backed && stored.evicted == 1);
        assert!(store.get(junk(0).0, 2_000).await.unwrap().is_none());
        assert!(store.get(junk(1).0, 2_000).await.unwrap().is_some());
        assert!(store.get(relayed, 2_000).await.unwrap().is_some());
        // An upload this relayer then relays itself leaves the uploads' room, and is never
        // dropped for another: the oldest after it goes instead.
        let (kept, kept_bytes) = junk(1);
        store
            .put(kept, &kept_bytes, Source::Relayed, 2_001)
            .await
            .unwrap();
        for (byte, evicted) in [(9, 0), (10, 1)] {
            let (next, next_bytes) = memo(byte);
            let stored = store
                .put(next, &next_bytes, Source::Uploaded, 2_001)
                .await
                .unwrap();
            assert_eq!(stored.evicted, evicted);
        }
        assert!(store.get(kept, 2_001).await.unwrap().is_some());
        assert!(store.get(junk(2).0, 2_001).await.unwrap().is_none());
        assert_eq!(
            count(&store, "expires_at IS NOT NULL AND NOT relayed").await,
            MAX_PROVISIONAL
        );
        assert_eq!(count(&store, "relayed").await, 2);
        // The relayed memos are promoted like any other, and the accounted bytes follow the rows.
        assert_eq!(store.promote(&[(relayed, 9), (kept, 9)]).await.unwrap(), 2);
        let rows = count(&store, "true").await;
        let total: i64 = store
            .pool
            .get()
            .await
            .unwrap()
            .query_one("SELECT total_bytes FROM seal_delivery.state WHERE id", &[])
            .await
            .unwrap()
            .get(0);
        assert_eq!(total, rows * (MEMO_BYTES as i64 + 256));
    }
}
