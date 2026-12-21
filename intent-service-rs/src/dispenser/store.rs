//! The encrypted inventory belongs to one pool. Keep spent/expired commitments
//! through the refund window so editing the fragment expiry cannot relist one.
use super::{
    payment::{Asset, Funded, Payment},
    recent::Block,
    work::Receipt,
};
use crate::config::Config;
use alloy::primitives::{Address, B256};
use anyhow::{Result, anyhow, ensure};
use chacha20poly1305::{
    ChaCha20Poly1305, KeyInit,
    aead::{Aead, Payload},
};
use deadpool_postgres::Pool;
use hkdf::Hkdf;
use rand::{RngCore, rngs::OsRng};
use sha2::{Digest, Sha256};
use tokio_postgres::{Client, Row, error::SqlState};
use zeroize::Zeroizing;

pub(super) struct Store {
    db: Pool,
    pool: Address,
    cipher: ChaCha20Poly1305,
    usdc: [u8; 32],
    usdt: [u8; 32],
}

pub(super) enum Previous {
    New,
    Unavailable,
    Assigned(Ticket),
}

pub(super) struct Ticket {
    pub commitment: B256,
    pub nullifier: B256,
    pub expires: u64,
    pub code: String,
    pub source: Option<Block>,
}

// Bind each encrypted code to the record checked before assignment.
fn context(pool: Address, cm: B256, nf: B256, expires: u64, source: Option<Block>) -> Vec<u8> {
    let mut aad = [
        pool.as_slice(),
        cm.as_slice(),
        nf.as_slice(),
        &expires.to_be_bytes(),
    ]
    .concat();
    if let Some(source) = source {
        aad.extend_from_slice(&source.number.to_be_bytes());
        aad.extend_from_slice(source.hash.as_slice());
    }
    aad
}

impl Store {
    pub async fn open(db: Pool, config: &Config, hkdf: &Hkdf<Sha256>) -> Result<Self> {
        let pool = config.pool;
        let mut key = Zeroizing::new([0; 32]);
        hkdf.expand(b"seal.sepolia.dispenser.storage.v1", &mut key[..])
            .expect("fixed size");
        // Only equality within this pool is needed for filtering. Keep the symbol
        // out of the table and leave the existing encrypted links unchanged.
        let mut usdc = [0; 32];
        let mut usdt = [0; 32];
        hkdf.expand(b"seal.sepolia.dispenser.asset.v1.USDC", &mut usdc)
            .expect("fixed size");
        hkdf.expand(b"seal.sepolia.dispenser.asset.v1.USDT", &mut usdt)
            .expect("fixed size");
        let client = db.get().await?;
        client
            .batch_execute(include_str!("../../migrations/041_dispenser.sql"))
            .await?;
        // Different executor lanes can use different relayer keys. Don't mix
        // unreadable tickets, even if both lanes start on an empty inventory.
        let key_id = Sha256::digest(&key[..]);
        client
            .execute(
                "INSERT INTO seal_dispenser.inventories(pool, key_id) VALUES ($1, $2)
             ON CONFLICT (pool) DO NOTHING",
                &[&pool.as_slice(), &&key_id[..]],
            )
            .await?;
        ensure!(
            client
                .query_opt(
                    "SELECT 1 FROM seal_dispenser.inventories WHERE pool = $1 AND key_id = $2",
                    &[&pool.as_slice(), &&key_id[..]]
                )
                .await?
                .is_some(),
            "Dispenser inventory belongs to a different relayer key"
        );
        let store = Self {
            db,
            pool,
            cipher: ChaCha20Poly1305::new((&*key).into()),
            usdc,
            usdt,
        };
        store.tag_existing(&client, config).await?;
        Ok(store)
    }

    // Upgrade unassigned links from the previous format, including links
    // reserved for the app. A recovery by receipt never needs a tag.
    async fn tag_existing(&self, client: &Client, config: &Config) -> Result<()> {
        loop {
            let rows = client
                .query(
                    "SELECT commitment, nullifier, expires, funding_block, funding_hash, sealed FROM seal_dispenser.payments
                 WHERE pool = $1 AND asset_tag IS NULL AND receipt IS NULL AND sealed IS NOT NULL
                   AND expires > EXTRACT(EPOCH FROM NOW()) LIMIT 128",
                    &[&self.pool.as_slice()],
                )
                .await?;
            if rows.is_empty() {
                break;
            }
            for row in rows {
                let ticket = self.decode(row)?;
                let payment = Payment::decode(config, &ticket.code)
                    .filter(|p| p.commitment == ticket.commitment)
                    .ok_or_else(|| anyhow!("Cannot identify the asset of a stored test payment"))?;
                client
                    .execute(
                        "UPDATE seal_dispenser.payments SET asset_tag = $3
                     WHERE pool = $1 AND commitment = $2 AND asset_tag IS NULL",
                        &[
                            &self.pool.as_slice(),
                            &ticket.commitment.as_slice(),
                            &self.tag(payment.asset),
                        ],
                    )
                    .await?;
            }
        }
        Ok(())
    }

    fn tag(&self, asset: Asset) -> &[u8] {
        match asset {
            Asset::Usdc => &self.usdc,
            Asset::Usdt => &self.usdt,
        }
    }

    pub async fn cleanup(&self, now: u64) -> Result<()> {
        let client = self.db.get().await?;
        client
            .execute(
                "DELETE FROM seal_dispenser.payments WHERE pool = $1 AND refund_after <= $2",
                &[&self.pool.as_slice(), &(now as i64)],
            )
            .await?;
        client
            .execute(
                "UPDATE seal_dispenser.payments SET sealed = NULL
             WHERE pool = $1 AND expires <= $2 AND sealed IS NOT NULL",
                &[&self.pool.as_slice(), &(now as i64)],
            )
            .await?;
        Ok(())
    }

    pub async fn donate(&self, payment: &Funded, code: &str, app_only: bool) -> Result<bool> {
        let mut nonce = [0u8; 12];
        OsRng.fill_bytes(&mut nonce);
        let aad = context(
            self.pool,
            payment.commitment,
            payment.nullifier,
            payment.expires,
            payment.source,
        );
        let cipher = self
            .cipher
            .encrypt(
                (&nonce).into(),
                Payload {
                    msg: code.as_bytes(),
                    aad: &aad,
                },
            )
            .map_err(|_| anyhow!("Could not store payment"))?;
        let sealed = [nonce.as_slice(), &cipher].concat();
        let height = payment
            .source
            .map(|b| i64::try_from(b.number))
            .transpose()?;
        let hash = payment.source.as_ref().map(|b| b.hash.as_slice());
        Ok(self.db.get().await?.execute(
            "INSERT INTO seal_dispenser.payments (pool, commitment, nullifier, expires, refund_after, sealed, app_only, asset_tag, funding_block, funding_hash)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (pool, commitment) DO NOTHING",
            &[&self.pool.as_slice(), &payment.commitment.as_slice(), &payment.nullifier.as_slice(),
              &(payment.expires as i64), &(payment.refund_after as i64), &sealed, &app_only, &self.tag(payment.asset), &height, &hash],
        ).await? == 1)
    }

    fn decode(&self, row: Row) -> Result<Ticket> {
        let commitment = B256::try_from(row.try_get::<_, &[u8]>("commitment")?)?;
        let nullifier = B256::try_from(row.try_get::<_, &[u8]>("nullifier")?)?;
        let expires = u64::try_from(row.try_get::<_, i64>("expires")?)?;
        let sealed: &[u8] = row.try_get("sealed")?;
        let (nonce, msg) = sealed
            .split_first_chunk::<12>()
            .ok_or_else(|| anyhow!("Bad payment"))?;
        let source = match (
            row.try_get::<_, Option<i64>>("funding_block")?,
            row.try_get::<_, Option<&[u8]>>("funding_hash")?,
        ) {
            (None, None) => None,
            (Some(number), Some(hash)) => Some(Block {
                number: u64::try_from(number)?,
                hash: B256::try_from(hash)?,
            }),
            _ => return Err(anyhow!("Incomplete funding record")),
        };
        let aad = context(self.pool, commitment, nullifier, expires, source);
        let code = self
            .cipher
            .decrypt(nonce.into(), Payload { msg, aad: &aad })
            .map_err(|_| anyhow!("Could not read payment"))?;
        Ok(Ticket {
            commitment,
            nullifier,
            expires,
            code: String::from_utf8(code)?,
            source,
        })
    }

    /// What this caller can receive: the app draws on every link, the public page only on
    /// those not kept for the app.
    pub async fn count(&self, cutoff: u64, app: bool, asset: Option<Asset>) -> Result<i64> {
        Ok(self
            .db
            .get()
            .await?
            .query_one(
                "SELECT count(*) FROM seal_dispenser.payments
             WHERE pool = $1 AND receipt IS NULL AND sealed IS NOT NULL AND expires > $2
               AND ($3 OR NOT app_only) AND ($4::bytea IS NULL OR asset_tag = $4)",
                &[
                    &self.pool.as_slice(),
                    &(cutoff as i64),
                    &app,
                    &asset.map(|a| self.tag(a)),
                ],
            )
            .await?
            .get(0))
    }

    pub async fn recover(&self, id: &Receipt, now: u64) -> Result<Previous> {
        let row = self
            .db
            .get()
            .await?
            .query_opt(
                "SELECT commitment, nullifier, expires, funding_block, funding_hash, sealed,
                    sealed IS NOT NULL AND expires > $3 AS available
             FROM seal_dispenser.payments WHERE pool = $1 AND receipt = $2",
                &[&self.pool.as_slice(), &id.as_slice(), &(now as i64)],
            )
            .await?;
        match row {
            None => Ok(Previous::New),
            Some(row) if row.get("available") => Ok(Previous::Assigned(self.decode(row)?)),
            Some(_) => Ok(Previous::Unavailable),
        }
    }

    /// The app's own links go first, so the public ones last longer for everyone else.
    pub async fn next(
        &self,
        cutoff: u64,
        app: bool,
        asset: Option<Asset>,
    ) -> Result<Option<Ticket>> {
        self.db
            .get()
            .await?
            .query_opt(
                "SELECT commitment, nullifier, expires, funding_block, funding_hash, sealed FROM seal_dispenser.payments
             WHERE pool = $1 AND receipt IS NULL AND sealed IS NOT NULL AND expires > $2
               AND ($3 OR NOT app_only) AND ($4::bytea IS NULL OR asset_tag = $4)
             ORDER BY app_only DESC, expires, commitment LIMIT 1",
                &[
                    &self.pool.as_slice(),
                    &(cutoff as i64),
                    &app,
                    &asset.map(|a| self.tag(a)),
                ],
            )
            .await?
            .map(|row| self.decode(row))
            .transpose()
    }

    /// The chain check takes place before this single conditional write, never
    /// inside a DB transaction. A race for either payment or receipt must retry.
    pub async fn assign(&self, cm: B256, id: &Receipt, cutoff: u64) -> Result<bool> {
        let result = self.db.get().await?.execute(
            "UPDATE seal_dispenser.payments SET receipt = $3
             WHERE pool = $1 AND commitment = $2 AND receipt IS NULL AND sealed IS NOT NULL AND expires > $4",
            &[&self.pool.as_slice(), &cm.as_slice(), &id.as_slice(), &(cutoff as i64)]
        ).await;
        match result {
            Err(e) if e.code() == Some(&SqlState::UNIQUE_VIOLATION) => Ok(false),
            other => Ok(other? == 1),
        }
    }

    pub async fn discard(&self, cm: B256) -> Result<()> {
        self.db.get().await?.execute(
            "UPDATE seal_dispenser.payments SET sealed = NULL WHERE pool = $1 AND commitment = $2",
            &[&self.pool.as_slice(), &cm.as_slice()]
        ).await?;
        Ok(())
    }
}
