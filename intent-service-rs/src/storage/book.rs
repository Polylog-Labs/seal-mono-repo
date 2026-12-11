//! The order hub's book of open intents, kept in Postgres behind security-definer functions.
//!
//! See `migrations/032_intent_book.sql`. The database enforces the one rule the book adds on top
//! of the chain: no two open intents may spend one note (share a nullifier).

use alloy::primitives::{Address, B256, U256};
use anyhow::{Context, Result};
use deadpool_postgres::Pool;
use serde_json::Value;
use tokio_postgres::error::SqlState;

/// Applied at startup. The migration replaces an incompatible intents table once.
pub const SCHEMA: &str = include_str!("../../migrations/032_intent_book.sql");

/// Open intents the book will hold. A full book rejects new intents until some close.
pub const CAPACITY: i32 = 50_000;

pub enum Admission {
    /// Newly published, or published again after it had expired or lost its backing.
    Admitted,
    /// Already open with the same content.
    Known,
    /// A nullifier of its proof already backs an open intent.
    Reserved,
    Full,
    /// The intent's pair holds as many open intents as it may.
    PairFull,
    /// The intent is worth less than its pair now asks: this many USD micros.
    BelowFloor(u64),
    /// A different intent is stored under this identifier, or the intent has already expired.
    Rejected,
}

/// Where an intent sits in the book: its market and value, and what that market allows.
pub struct Placement {
    /// The sold position, then the bought one.
    pub pair: [u8; 64],
    /// The intent's value in USD micros, `None` when its sold position has no feed.
    pub worth: Option<u64>,
    /// The value, in USD micros, an intent needs to join an empty pair.
    pub floor: u64,
    /// Open intents one pair may hold.
    pub pair_capacity: u32,
    /// Each time a pair gains this many open intents, its floor doubles.
    pub doubling: u32,
}

impl Placement {
    pub fn pair(sell: U256, buy: U256) -> [u8; 64] {
        let mut pair = [0; 64];
        pair[..32].copy_from_slice(&sell.to_be_bytes::<32>());
        pair[32..].copy_from_slice(&buy.to_be_bytes::<32>());
        pair
    }
}

/// How an intent left the book.
#[derive(Clone, PartialEq, Eq)]
pub enum Outcome {
    /// The adapter's `IntentFilled`, as `GET /relay/intents/{id}` serves it (`auction::Fill::wire`).
    Filled(Value),
    /// A nullifier of its proof was spent without a fill: its owner spent the note.
    Cancelled,
    Expired,
}

impl Outcome {
    fn text(&self) -> &'static str {
        match self {
            Self::Filled(_) => "filled",
            Self::Cancelled => "cancelled",
            Self::Expired => "expired",
        }
    }
}

pub struct Open {
    pub sequence: i64,
    pub id: B256,
    pub intent: Value,
    pub expires_at: i64,
}

pub struct Saved {
    pub status: String,
    pub intent: Value,
    pub expires_at: i64,
    /// The fill of a filled intent.
    pub fill: Option<Value>,
}

#[allow(clippy::too_many_arguments)]
pub async fn admit(
    pool: &Pool,
    chain_id: u64,
    adapter: Address,
    id: B256,
    intent: &Value,
    expires_at: u64,
    keys: &[B256],
    placement: &Placement,
) -> Result<Admission> {
    admit_within(
        pool, chain_id, adapter, id, intent, expires_at, keys, placement, CAPACITY,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn admit_within(
    pool: &Pool,
    chain_id: u64,
    adapter: Address,
    id: B256,
    intent: &Value,
    expires_at: u64,
    keys: &[B256],
    placement: &Placement,
    capacity: i32,
) -> Result<Admission> {
    let keys: Vec<&[u8]> = keys.iter().map(B256::as_slice).collect();
    let worth = placement.worth.map(i64::try_from).transpose()?;
    let result = pool
        .get()
        .await
        .context("Book storage unavailable")?
        .query_one(
            "SELECT seal_book.admit($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)",
            &[
                &id.as_slice(),
                &i64::try_from(chain_id)?,
                &adapter.as_slice(),
                intent,
                &i64::try_from(expires_at)?,
                &keys,
                &capacity,
                &placement.pair.as_slice(),
                &worth,
                &i32::try_from(placement.pair_capacity)?,
                &i64::try_from(placement.floor)?,
                &i32::try_from(placement.doubling)?,
            ],
        )
        .await;
    match result {
        Ok(row) if row.get::<_, &str>(0) == "known" => Ok(Admission::Known),
        Ok(_) => Ok(Admission::Admitted),
        Err(error) => match error.code() {
            Some(&SqlState::UNIQUE_VIOLATION) => Ok(Admission::Reserved),
            Some(code) if code.code() == "53000" => Ok(Admission::Full),
            Some(code) if code.code() == "53B01" => Ok(Admission::PairFull),
            Some(code) if code.code() == "53B02" => Ok(Admission::BelowFloor(
                error
                    .as_db_error()
                    .and_then(|db| db.detail())
                    .and_then(|detail| detail.parse().ok())
                    .unwrap_or(u64::MAX),
            )),
            Some(&SqlState::INVALID_PARAMETER_VALUE) => Ok(Admission::Rejected),
            _ => Err(anyhow::anyhow!("Book storage unavailable")),
        },
    }
}

/// Closes an open intent. Returns false when it was not open. A fill also corrects an intent
/// closed as cancelled.
pub async fn close(pool: &Pool, id: B256, outcome: &Outcome) -> Result<bool> {
    let fill = match outcome {
        Outcome::Filled(fill) => Some(fill),
        _ => None,
    };
    Ok(pool
        .get()
        .await
        .context("Book storage unavailable")?
        .query_one(
            "SELECT seal_book.close($1,$2,$3)",
            &[&id.as_slice(), &outcome.text(), &fill],
        )
        .await
        .map_err(|_| anyhow::anyhow!("Book storage unavailable"))?
        .get(0))
}

/// Open intents with a sequence above `after`, oldest first.
pub async fn page(
    pool: &Pool,
    chain_id: u64,
    adapter: Address,
    after: i64,
    limit: i32,
) -> Result<Vec<Open>> {
    let rows = pool
        .get()
        .await
        .context("Book storage unavailable")?
        .query(
            "SELECT sequence,id,intent,expires_at FROM seal_book.page($1,$2,$3,$4)",
            &[
                &i64::try_from(chain_id)?,
                &adapter.as_slice(),
                &after,
                &limit,
            ],
        )
        .await
        .map_err(|_| anyhow::anyhow!("Book storage unavailable"))?;
    Ok(rows
        .into_iter()
        .map(|row| Open {
            sequence: row.get(0),
            id: B256::from_slice(row.get(1)),
            intent: row.get(2),
            expires_at: row.get(3),
        })
        .collect())
}

pub async fn lookup(pool: &Pool, id: B256) -> Result<Option<Saved>> {
    Ok(pool
        .get()
        .await
        .context("Book storage unavailable")?
        .query_opt(
            "SELECT status,intent,expires_at,fill FROM seal_book.lookup($1)",
            &[&id.as_slice()],
        )
        .await
        .map_err(|_| anyhow::anyhow!("Book storage unavailable"))?
        .map(|row| Saved {
            status: row.get(0),
            intent: row.get(1),
            expires_at: row.get(2),
            fill: row.get(3),
        }))
}

pub async fn prune(pool: &Pool) -> Result<()> {
    pool.get()
        .await
        .context("Book storage unavailable")?
        .execute("SELECT seal_book.prune()", &[])
        .await
        .map_err(|_| anyhow::anyhow!("Book storage unavailable"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::postgres::Database;
    use serde_json::json;

    const CHAIN: u64 = 31337;
    const ADAPTER: Address = Address::repeat_byte(0xAD);
    const FAR: u64 = 4_000_000_000;

    fn filled() -> Outcome {
        Outcome::Filled(json!({"transactionHash": B256::repeat_byte(9), "credit": "1"}))
    }

    fn word(value: u64) -> B256 {
        B256::from(U256::from(value))
    }

    /// A pair no test fills, with no value floor.
    fn open_market() -> Placement {
        Placement {
            pair: Placement::pair(U256::from(1), U256::from(2)),
            worth: None,
            floor: 0,
            pair_capacity: 1000,
            doubling: 1000,
        }
    }

    /// Admits intent `n` backed by `note` on account slot marker `slot`.
    async fn publish(pool: &Pool, n: u64, note: u64, slot: u64) -> Admission {
        admit(
            pool,
            CHAIN,
            ADAPTER,
            word(n),
            &json!({"n":n}),
            FAR,
            &[word(note), word(slot)],
            &open_market(),
        )
        .await
        .unwrap()
    }

    /// Admits intent `n` on the pair `pair`, worth `worth` USD micros, under `floor` and `doubling`.
    async fn place(pool: &Pool, n: u64, pair: u8, worth: Option<u64>, floor: u64) -> Admission {
        admit(
            pool,
            CHAIN,
            ADAPTER,
            word(n),
            &json!({"n":n}),
            FAR,
            &[word(10_000 + n), word(20_000 + n)],
            &Placement {
                pair: Placement::pair(U256::from(pair), U256::from(0xEE)),
                worth,
                floor,
                pair_capacity: 5,
                doubling: 2,
            },
        )
        .await
        .unwrap()
    }

    async fn open_ids(pool: &Pool, after: i64, limit: i32) -> Vec<B256> {
        page(pool, CHAIN, ADAPTER, after, limit)
            .await
            .unwrap()
            .into_iter()
            .map(|open| open.id)
            .collect()
    }

    #[tokio::test]
    #[ignore = "Starts a disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
    async fn book_postgres_enforces_reservations_and_follows_the_intent_lifecycle() {
        let database = Database::start();
        let pool = database.pool();
        // Applying the migration twice must retain the new book.
        pool.get()
            .await
            .unwrap()
            .batch_execute(
                "CREATE SCHEMA seal_book; CREATE TABLE seal_book.intents(id bytea, pair bytea);
                 INSERT INTO seal_book.intents VALUES('\\x01','\\x02');",
            )
            .await
            .unwrap();
        for _ in 0..2 {
            pool.get()
                .await
                .unwrap()
                .batch_execute(SCHEMA)
                .await
                .unwrap();
        }

        assert!(matches!(
            publish(&pool, 1, 100, 200).await,
            Admission::Admitted
        ));
        assert!(matches!(
            publish(&pool, 1, 100, 200).await,
            Admission::Known
        ));
        // Same note on another slot, and another note on the same slot, both compete with intent 1.
        assert!(matches!(
            publish(&pool, 2, 100, 201).await,
            Admission::Reserved
        ));
        assert!(matches!(
            publish(&pool, 3, 101, 200).await,
            Admission::Reserved
        ));
        assert!(lookup(&pool, word(2)).await.unwrap().is_none());
        // A different note on a different slot is independent.
        assert!(matches!(
            publish(&pool, 4, 102, 202).await,
            Admission::Admitted
        ));
        // The same identifier with different content is refused.
        let changed = admit(
            &pool,
            CHAIN,
            ADAPTER,
            word(1),
            &json!({"n":9}),
            FAR,
            &[word(100), word(200)],
            &open_market(),
        )
        .await
        .unwrap();
        assert!(matches!(changed, Admission::Rejected));
        // An intent that has already expired is refused.
        let stale = admit(
            &pool,
            CHAIN,
            ADAPTER,
            word(5),
            &json!({"n":5}),
            1,
            &[word(103), word(203)],
            &open_market(),
        )
        .await
        .unwrap();
        assert!(matches!(stale, Admission::Rejected));

        assert_eq!(open_ids(&pool, 0, 200).await, [word(1), word(4)]);
        let first = page(&pool, CHAIN, ADAPTER, 0, 1).await.unwrap();
        assert_eq!(first.len(), 1);
        assert_eq!(open_ids(&pool, first[0].sequence, 200).await, [word(4)]);
        assert!(page(&pool, 1, ADAPTER, 0, 200).await.unwrap().is_empty());
        assert!(
            page(&pool, CHAIN, Address::repeat_byte(1), 0, 200)
                .await
                .unwrap()
                .is_empty()
        );

        // Losing its backing closes intent 1 and frees the note and the slot for another intent.
        assert!(close(&pool, word(1), &Outcome::Cancelled).await.unwrap());
        assert!(!close(&pool, word(1), &Outcome::Cancelled).await.unwrap());
        assert_eq!(
            lookup(&pool, word(1)).await.unwrap().unwrap().status,
            "cancelled"
        );
        assert!(matches!(
            publish(&pool, 2, 100, 201).await,
            Admission::Admitted
        ));
        // Intent 1 cannot return while intent 2 holds its note.
        assert!(matches!(
            publish(&pool, 1, 100, 200).await,
            Admission::Reserved
        ));
        assert_eq!(
            lookup(&pool, word(1)).await.unwrap().unwrap().status,
            "cancelled"
        );
        // Once intent 2 expires, intent 1 may be published again, as after a reorganization.
        assert!(close(&pool, word(2), &Outcome::Expired).await.unwrap());
        assert!(matches!(
            publish(&pool, 1, 100, 200).await,
            Admission::Admitted
        ));
        assert_eq!(
            lookup(&pool, word(1)).await.unwrap().unwrap().status,
            "open"
        );

        // A reopened intent moves to the end of the book, so a reader past its old position sees it.
        let cursor = page(&pool, CHAIN, ADAPTER, 0, 200).await.unwrap();
        assert_eq!(
            cursor.iter().map(|open| open.id).collect::<Vec<_>>(),
            [word(4), word(1)]
        );
        let seen = cursor.last().unwrap().sequence;
        assert!(close(&pool, word(4), &filled()).await.unwrap());
        assert_eq!(
            lookup(&pool, word(4)).await.unwrap().unwrap().status,
            "filled"
        );
        // The hub admits only what the adapter validates, so a filled intent that validates again
        // was filled in a block that no longer exists. It returns, after the reader's cursor.
        assert!(matches!(
            publish(&pool, 4, 102, 202).await,
            Admission::Admitted
        ));
        assert_eq!(open_ids(&pool, seen, 200).await, [word(4)]);
        assert!(close(&pool, word(1), &filled()).await.unwrap());
        assert!(close(&pool, word(4), &Outcome::Cancelled).await.unwrap());
        assert!(open_ids(&pool, 0, 200).await.is_empty());
        let saved = lookup(&pool, word(1)).await.unwrap().unwrap();
        assert_eq!(
            saved.fill,
            Some(json!({"transactionHash": B256::repeat_byte(9), "credit": "1"}))
        );
        // A fill learned after its nullifier was read spent corrects the cancellation, once.
        assert!(close(&pool, word(5), &filled()).await.is_ok());
        assert!(!close(&pool, word(4), &filled()).await.unwrap());
        let corrected = lookup(&pool, word(4)).await.unwrap().unwrap();
        assert_eq!(
            (corrected.status.as_str(), corrected.fill.is_some()),
            ("filled", true)
        );
        assert!(!close(&pool, word(4), &Outcome::Cancelled).await.unwrap());

        // A full book refuses new intents without disturbing open ones.
        assert!(matches!(
            publish(&pool, 6, 104, 204).await,
            Admission::Admitted
        ));
        let full = admit_within(
            &pool,
            CHAIN,
            ADAPTER,
            word(7),
            &json!({"n":7}),
            FAR,
            &[word(105), word(205)],
            &open_market(),
            1,
        )
        .await
        .unwrap();
        assert!(matches!(full, Admission::Full));
        assert_eq!(open_ids(&pool, 0, 200).await, [word(6)]);

        // Recently closed intents remain readable; pruning removes only long-closed ones.
        prune(&pool).await.unwrap();
        assert_eq!(
            lookup(&pool, word(1)).await.unwrap().unwrap().status,
            "filled"
        );
        pool.get()
            .await
            .unwrap()
            .execute("UPDATE seal_book.intents SET closed_at=closed_at-interval '8 days' WHERE status='filled'", &[])
            .await
            .unwrap();
        prune(&pool).await.unwrap();
        assert!(lookup(&pool, word(1)).await.unwrap().is_none());
        assert!(lookup(&pool, word(4)).await.unwrap().is_none());
        assert_eq!(
            lookup(&pool, word(6)).await.unwrap().unwrap().status,
            "open"
        );
    }

    #[tokio::test]
    #[ignore = "Starts a disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
    async fn book_postgres_bounds_each_pair_by_count_and_by_value() {
        let database = Database::start();
        let pool = database.pool();
        pool.get()
            .await
            .unwrap()
            .batch_execute(SCHEMA)
            .await
            .unwrap();
        // An empty pair asks for the minimum; refused intents are not stored.
        assert!(matches!(
            place(&pool, 1, 1, Some(99), 100).await,
            Admission::BelowFloor(100)
        ));
        assert!(lookup(&pool, word(1)).await.unwrap().is_none());
        assert!(matches!(
            place(&pool, 1, 1, Some(100), 100).await,
            Admission::Admitted
        ));
        assert!(matches!(
            place(&pool, 2, 1, Some(150), 100).await,
            Admission::Admitted
        ));
        // Two open intents double what the next one must be worth.
        assert!(matches!(
            place(&pool, 3, 1, Some(199), 100).await,
            Admission::BelowFloor(200)
        ));
        assert!(matches!(
            place(&pool, 3, 1, Some(200), 100).await,
            Admission::Admitted
        ));
        // Another pair starts again from the minimum.
        assert!(matches!(
            place(&pool, 10, 2, Some(100), 100).await,
            Admission::Admitted
        ));
        // An intent without a feed is counted, and skips the value check.
        assert!(matches!(
            place(&pool, 4, 1, None, 100).await,
            Admission::Admitted
        ));
        assert!(matches!(
            place(&pool, 5, 1, Some(399), 100).await,
            Admission::BelowFloor(400)
        ));
        assert!(matches!(
            place(&pool, 5, 1, Some(400), 100).await,
            Admission::Admitted
        ));
        // Five open intents fill the pair, whatever the next one is worth.
        assert!(matches!(
            place(&pool, 6, 1, Some(1_000_000_000_000), 100).await,
            Admission::PairFull
        ));
        // A closed intent frees its place, and the floor follows the count.
        assert!(close(&pool, word(1), &filled()).await.unwrap());
        assert!(matches!(
            place(&pool, 6, 1, Some(399), 100).await,
            Admission::BelowFloor(400)
        ));
        assert!(matches!(
            place(&pool, 6, 1, Some(400), 100).await,
            Admission::Admitted
        ));
        let row = pool
            .get()
            .await
            .unwrap()
            .query_one(
                "SELECT pair,notional FROM seal_book.intents WHERE id=$1",
                &[&word(6).as_slice()],
            )
            .await
            .unwrap();
        assert_eq!(
            row.get::<_, Vec<u8>>(0),
            Placement::pair(U256::from(1), U256::from(0xEE))
        );
        assert_eq!(row.get::<_, Option<i64>>(1), Some(400));
        // A malformed placement is refused as invalid, never stored.
        let invalid = admit(
            &pool,
            CHAIN,
            ADAPTER,
            word(7),
            &json!({"n":7}),
            FAR,
            &[word(30_007), word(40_007)],
            &Placement {
                pair: Placement::pair(U256::from(3), U256::from(0xEE)),
                worth: Some(1),
                floor: 0,
                pair_capacity: 5,
                doubling: 0,
            },
        )
        .await
        .unwrap();
        assert!(matches!(invalid, Admission::Rejected));
    }
}
