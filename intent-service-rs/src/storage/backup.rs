//! Encrypted account backups, format 2: one write-once slot per copy.
//!
//! The app encrypts the account file under a key from the owner's recovery words, pads it to one
//! fixed size and writes each copy to a fresh slot. A slot's ID is the SHA-256 of a one-time
//! (Lamport, hash-based) public key the same words derive, and every write, the first included,
//! carries that key's signature over the slot, the data and an erase commitment. So only the
//! owner can fill a slot, nobody can squat or replace one, and a replicating relayer checks a copy
//! before keeping it, all without a discrete-log assumption.
//!
//! Nothing here can read a copy or tell two copies of one account apart: there is no index, no
//! stored time and no change order, and slots are never listed. A copy is found only by its ID.
//! The owner erases its older copies by revealing a slot's erase token; the slot then keeps only
//! the token, which proves to the owner, who can derive it, that the copy was erased, not lost.
//!

use anyhow::{Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

pub const SCHEMA: &str = include_str!("../../migrations/017_account_backup_private.sql");
pub const FORMAT: &str = "seal-backup-v2";
/// The one size of every stored copy, whatever the account's: its size says nothing.
pub const BUCKET: usize = 1_048_576;
/// A Lamport signature: for each of 256 message bits, one secret and one public hash.
pub const SIGNATURE: usize = 256 * 64;
/// Base64-encoded ciphertext, one-time signature and JSON envelope.
pub const MAX_BODY: usize = (BUCKET + SIGNATURE).div_ceil(3) * 4 + 4096;

pub fn valid_id(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}
fn hash32(value: &str) -> Result<[u8; 32]> {
    ensure!(valid_id(value), "Invalid 32-byte hex value");
    Ok(hex::decode(value)?.try_into().expect("32 bytes"))
}
/// What a write signs: the slot, the erase commitment and the data.
pub fn message(id: &[u8; 32], erase: &[u8; 32], data: &[u8]) -> [u8; 32] {
    let mut hash = Sha256::new();
    hash.update(b"seal.backup.v2|write");
    hash.update(id);
    hash.update(erase);
    hash.update(Sha256::digest(data));
    hash.finalize().into()
}

/// The slot ID a signature proves for `message`: the hash of the Lamport public key it opens.
/// For each bit `m_j` (most significant first) it reveals the secret behind `p[j][m_j]` and gives
/// `p[j][1 − m_j]`; the key is `p[0][0] ‖ p[0][1] ‖ … ‖ p[255][1]`.
pub fn signed_id(message: &[u8; 32], signature: &[u8]) -> Option<[u8; 32]> {
    if signature.len() != SIGNATURE {
        return None;
    }
    let mut key = vec![0u8; 512 * 32];
    for (j, pair) in signature.chunks_exact(64).enumerate() {
        let bit = usize::from((message[j / 8] >> (7 - j % 8)) & 1);
        let revealed = Sha256::digest(&pair[..32]);
        key[(2 * j + bit) * 32..(2 * j + bit + 1) * 32].copy_from_slice(&revealed);
        key[(2 * j + 1 - bit) * 32..(2 * j + 2 - bit) * 32].copy_from_slice(&pair[32..]);
    }
    Some(Sha256::digest(&key).into())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WriteRequest {
    data: String,
    signature: String,
    erase: String,
}

/// A checked write: one bucket of data, signed by the slot's own key.
#[derive(Clone, Debug, PartialEq)]
pub struct Write {
    pub id: [u8; 32],
    pub data: Vec<u8>,
    pub signature: Vec<u8>,
    pub erase: [u8; 32],
}
impl Write {
    pub fn parse(id: &str, body: &[u8]) -> Result<Self, Refusal> {
        if body.len() > MAX_BODY {
            return Err(Refusal::Malformed);
        }
        let request: WriteRequest = serde_json::from_slice(body).map_err(|_| Refusal::Malformed)?;
        let decode = |text: &str| base64::decode(text).map_err(|_| Refusal::Malformed);
        Self::new(
            hash32(id).map_err(|_| Refusal::Malformed)?,
            decode(&request.data)?,
            decode(&request.signature)?,
            hash32(&request.erase).map_err(|_| Refusal::Malformed)?,
        )
    }
    pub fn new(
        id: [u8; 32],
        data: Vec<u8>,
        signature: Vec<u8>,
        erase: [u8; 32],
    ) -> Result<Self, Refusal> {
        if data.len() != BUCKET || signature.len() != SIGNATURE {
            return Err(Refusal::Malformed);
        }
        // Every write, the first one too: a slot is filled only by the key it is named after.
        if signed_id(&message(&id, &erase, &data), &signature) != Some(id) {
            return Err(Refusal::Unsigned);
        }
        Ok(Self {
            id,
            data,
            signature,
            erase,
        })
    }
    fn bytes(&self) -> i64 {
        (self.data.len() + self.signature.len()) as i64
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Refusal {
    /// Not one bucket of data with a signature, an erase commitment and nothing else.
    Malformed,
    /// Not signed by the key the slot is named after.
    Unsigned,
    /// The slot holds another copy, or was erased. Slots are written once.
    Taken,
}
impl Refusal {
    pub fn message(self) -> &'static str {
        match self {
            Self::Malformed => "Invalid backup",
            Self::Unsigned => "This write isn't signed by the slot's key",
            Self::Taken => "This slot holds another copy",
        }
    }
}

/// What a slot holds. There is nothing else to know about it: no time, no order, no owner.
#[derive(Clone, Debug, PartialEq)]
pub enum Slot {
    Stored {
        data: Vec<u8>,
        signature: Vec<u8>,
        erase: [u8; 32],
    },
    /// Erased by its owner, who revealed this token (SHA-256 of it was the erase commitment).
    Erased { token: [u8; 32] },
}
impl Slot {
    /// The API's answer for slot `id`.
    pub fn to_json(&self, id: &str) -> Value {
        match self {
            Self::Stored {
                data,
                signature,
                erase,
            } => json!({
                "format": FORMAT,
                "id": id,
                "state": "stored",
                "data": base64::encode(data),
                "signature": base64::encode(signature),
                "erase": hex::encode(erase),
            }),
            Self::Erased { token } => json!({
                "format": FORMAT,
                "id": id,
                "state": "erased",
                "token": hex::encode(token),
            }),
        }
    }
    /// A peer's answer for slot `id`. A stored copy must verify as a write would; an erase claim
    /// can't be checked here (only the owner can derive the token) and is never kept.
    pub fn from_json(id: &str, value: &Value) -> Result<Self> {
        ensure!(
            value["format"] == FORMAT && value["id"] == id,
            "Not this slot"
        );
        let text = |key: &str| value[key].as_str().unwrap_or_default().to_owned();
        match value["state"].as_str() {
            Some("stored") => {
                let write = Write::new(
                    hash32(id)?,
                    base64::decode(&text("data"))?,
                    base64::decode(&text("signature"))?,
                    hash32(&text("erase"))?,
                )
                .map_err(|refusal| anyhow::anyhow!(refusal.message()))?;
                Ok(Self::Stored {
                    data: write.data,
                    signature: write.signature,
                    erase: write.erase,
                })
            }
            Some("erased") => Ok(Self::Erased {
                token: hash32(&text("token"))?,
            }),
            _ => anyhow::bail!("Invalid backup slot"),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Put {
    Stored,
    /// The same write was already stored: a retry.
    Same,
}

#[derive(Debug)]
pub enum PutError {
    Refused(Refusal),
    /// The proof of work was already spent on an earlier write.
    Reused,
    Full,
    /// Storage failed. Database errors are not passed on: they may name the database.
    Unavailable,
}
impl From<anyhow::Error> for PutError {
    fn from(_: anyhow::Error) -> Self {
        Self::Unavailable
    }
}
impl From<tokio_postgres::Error> for PutError {
    fn from(_: tokio_postgres::Error) -> Self {
        Self::Unavailable
    }
}
impl From<deadpool_postgres::PoolError> for PutError {
    fn from(_: deadpool_postgres::PoolError) -> Self {
        Self::Unavailable
    }
}

#[derive(Debug, PartialEq)]
pub enum EraseError {
    Missing,
    WrongToken,
    Unavailable,
}
impl From<tokio_postgres::Error> for EraseError {
    fn from(_: tokio_postgres::Error) -> Self {
        Self::Unavailable
    }
}
impl From<deadpool_postgres::PoolError> for EraseError {
    fn from(_: deadpool_postgres::PoolError) -> Self {
        Self::Unavailable
    }
}

fn slot_of(row: &tokio_postgres::Row) -> Option<Slot> {
    let fixed = |bytes: Option<Vec<u8>>| bytes.and_then(|b| <[u8; 32]>::try_from(b).ok());
    match (
        row.get::<_, Option<Vec<u8>>>(0),
        row.get::<_, Option<Vec<u8>>>(1),
        fixed(row.get(2)),
        fixed(row.get(3)),
    ) {
        (Some(data), Some(signature), Some(erase), None) => Some(Slot::Stored {
            data,
            signature,
            erase,
        }),
        (None, None, None, Some(token)) => Some(Slot::Erased { token }),
        _ => None,
    }
}

#[derive(Clone)]
pub struct Store {
    pub pool: deadpool_postgres::Pool,
    /// Local ceiling on total live payload bytes. The shared database limit always applies.
    pub max_bytes: Option<i64>,
}
impl Store {
    fn limit(&self, database: i64) -> i64 {
        self.max_bytes.map_or(database, |cap| cap.min(database))
    }

    pub async fn health(&self) -> Value {
        let result: Result<Value> = async {
            let row = self
                .pool
                .get()
                .await?
                .query_one(
                    "SELECT version,total_bytes,max_bytes FROM seal_backup.state WHERE id",
                    &[],
                )
                .await?;
            let ready = row.get::<_, i32>(0) == 2;
            let used: i64 = row.get(1);
            let limit = self.limit(row.get(2));
            let headroom = limit.saturating_sub(used) >= (BUCKET + SIGNATURE) as i64
                && i128::from(used) * 10 < i128::from(limit) * 9;
            Ok(json!({"readable":ready,"writable":ready && headroom}))
        }
        .await;
        result.unwrap_or(json!({"readable":false,"writable":false}))
    }

    /// Stores one copy in its slot. `stamp` is the hash and expiry of the write's proof of work;
    /// it is spent only when the write is stored. Read-through responses never enter this store.
    pub async fn put(
        &self,
        write: &Write,
        stamp: Option<(&[u8], i64)>,
        now: u64,
    ) -> Result<Put, PutError> {
        let mut client = self.pool.get().await?;
        let tx = client.transaction().await?;
        tx.batch_execute("SET LOCAL statement_timeout='10s'; SET LOCAL lock_timeout='3s'")
            .await?;
        // One writer at a time: quotas stay exact and a slot is filled once.
        let state = tx
            .query_one(
                "SELECT version,total_bytes,max_bytes FROM seal_backup.state WHERE id FOR UPDATE",
                &[],
            )
            .await?;
        if state.get::<_, i32>(0) != 2 {
            return Err(PutError::Unavailable);
        }
        if let Some((hash, expires)) = stamp {
            tx.execute(
                "DELETE FROM seal_backup.stamps WHERE expires_at<$1",
                &[&(now as i64)],
            )
            .await?;
            let fresh = tx
                .execute(
                    "INSERT INTO seal_backup.stamps(hash,expires_at) VALUES($1,$2) ON CONFLICT DO NOTHING",
                    &[&hash, &expires],
                )
                .await?;
            if fresh == 0 {
                return Err(PutError::Reused);
            }
        }
        let id = write.id.to_vec();
        let held = tx
            .query_opt(
                "SELECT data,signature,erase,token FROM seal_backup.copies WHERE id=$1 FOR UPDATE",
                &[&id],
            )
            .await?
            .as_ref()
            .map(slot_of);
        if let Some(held) = held {
            let same = held
                == Some(Slot::Stored {
                    data: write.data.clone(),
                    signature: write.signature.clone(),
                    erase: write.erase,
                });
            if !same {
                return Err(PutError::Refused(Refusal::Taken));
            }
            tx.commit().await?;
            return Ok(Put::Same);
        }
        // Enforce the lower ceiling under the same lock as the shared counter.
        // Retrying an existing write above is still safe during a capacity freeze.
        let total = state
            .get::<_, i64>(1)
            .checked_add(write.bytes())
            .filter(|&total| total <= self.limit(state.get(2)))
            .ok_or(PutError::Full)?;
        tx.execute(
            "INSERT INTO seal_backup.copies(id,data,signature,erase) VALUES($1,$2,$3,$4)",
            &[&id, &write.data, &write.signature, &write.erase.to_vec()],
        )
        .await?;
        tx.execute(
            "UPDATE seal_backup.state SET total_bytes=$1 WHERE id",
            &[&total],
        )
        .await?;
        tx.commit().await?;
        Ok(Put::Stored)
    }

    pub async fn get(&self, id: &str) -> Result<Option<Slot>> {
        let id = hash32(id)?.to_vec();
        Ok(self
            .pool
            .get()
            .await?
            .query_opt(
                "SELECT data,signature,erase,token FROM seal_backup.copies WHERE id=$1",
                &[&id],
            )
            .await?
            .as_ref()
            .and_then(slot_of))
    }

    /// Erases a stored copy when `token` hashes to its erase commitment. Erasing twice is fine.
    pub async fn erase(&self, id: &str, token: &[u8; 32]) -> Result<(), EraseError> {
        let id = hash32(id).map_err(|_| EraseError::Missing)?.to_vec();
        let mut client = self.pool.get().await?;
        let tx = client.transaction().await?;
        tx.batch_execute("SET LOCAL statement_timeout='10s'; SET LOCAL lock_timeout='3s'")
            .await?;
        let state = tx
            .query_one(
                "SELECT total_bytes FROM seal_backup.state WHERE id FOR UPDATE",
                &[],
            )
            .await?;
        let held = tx
            .query_opt(
                "SELECT data,signature,erase,token FROM seal_backup.copies WHERE id=$1 FOR UPDATE",
                &[&id],
            )
            .await?;
        let Some(held) = held.as_ref().and_then(slot_of) else {
            return Err(EraseError::Missing);
        };
        match held {
            Slot::Erased { token: kept } if &kept == token => return Ok(()),
            Slot::Erased { .. } => return Err(EraseError::WrongToken),
            Slot::Stored {
                data,
                signature,
                erase,
            } => {
                if <[u8; 32]>::from(Sha256::digest(token)) != erase {
                    return Err(EraseError::WrongToken);
                }
                let freed = (data.len() + signature.len()) as i64;
                tx.execute(
                    "UPDATE seal_backup.copies SET data=NULL,signature=NULL,erase=NULL,token=$2 WHERE id=$1",
                    &[&id, &token.to_vec()],
                )
                .await?;
                tx.execute(
                    "UPDATE seal_backup.state SET total_bytes=$1 WHERE id",
                    &[&(state.get::<_, i64>(0) - freed).max(0)],
                )
                .await?;
            }
        }
        tx.commit().await?;
        Ok(())
    }
}

/// Standard base64 with padding, canonical only. The crate has no base64 dependency of its own.
pub mod base64 {
    use anyhow::{Result, ensure};
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

    pub fn encode(bytes: &[u8]) -> String {
        let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
        for chunk in bytes.chunks(3) {
            let n = (chunk[0] as u32) << 16
                | (*chunk.get(1).unwrap_or(&0) as u32) << 8
                | *chunk.get(2).unwrap_or(&0) as u32;
            for i in 0..4 {
                out.push(if i <= chunk.len() {
                    ALPHABET[(n >> (18 - 6 * i) & 63) as usize] as char
                } else {
                    '='
                });
            }
        }
        out
    }
    pub fn decode(text: &str) -> Result<Vec<u8>> {
        let bytes = text.as_bytes();
        ensure!(bytes.len().is_multiple_of(4), "Invalid base64");
        let mut out = Vec::with_capacity(bytes.len() / 4 * 3);
        for (index, chunk) in bytes.chunks(4).enumerate() {
            let last = index == bytes.len() / 4 - 1;
            let padding = chunk.iter().rev().take_while(|b| **b == b'=').count();
            ensure!(padding <= 2 && (padding == 0 || last), "Invalid base64");
            let mut n = 0u32;
            for (i, byte) in chunk.iter().enumerate() {
                let value = if i >= 4 - padding {
                    0
                } else {
                    ALPHABET
                        .iter()
                        .position(|a| a == byte)
                        .ok_or_else(|| anyhow::anyhow!("Invalid base64"))?
                        as u32
                };
                n = n << 6 | value;
            }
            let decoded = [(n >> 16) as u8, (n >> 8) as u8, n as u8];
            out.extend_from_slice(&decoded[..3 - padding]);
        }
        // Reject non-canonical spellings (stray bits in the last symbol).
        ensure!(encode(&out) == text, "Invalid base64");
        Ok(out)
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use hmac::{Hmac, Mac};

    fn hkdf32(ikm: &[u8], salt: &[u8], info: &[u8]) -> [u8; 32] {
        let mut out = [0; 32];
        hkdf::Hkdf::<Sha256>::new(Some(salt), ikm)
            .expand(info, &mut out)
            .unwrap();
        out
    }
    /// A slot's Lamport key, derived as the app does (apps/web/src/account-backup-crypto.ts).
    pub(crate) struct SlotKey {
        pub id: [u8; 32],
        secrets: Vec<[u8; 32]>,
        publics: Vec<[u8; 32]>,
        pub erase_token: [u8; 32],
    }
    impl SlotKey {
        pub fn new(prf: &[u8; 32], index: u64) -> Self {
            let sign = hkdf32(prf, b"seal.backup.v2", b"seal.backup.v2|sign");
            let erase = hkdf32(prf, b"seal.backup.v2", b"seal.backup.v2|erase");
            let w = hkdf32(
                &sign,
                b"",
                format!("seal.backup.v2|slot|{index}").as_bytes(),
            );
            let (mut secrets, mut publics) = (Vec::new(), Vec::new());
            for k in 0u16..512 {
                let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(&w).unwrap();
                mac.update(&k.to_be_bytes());
                let secret: [u8; 32] = mac.finalize().into_bytes().into();
                publics.push(Sha256::digest(secret).into());
                secrets.push(secret);
            }
            Self {
                id: Sha256::digest(publics.concat()).into(),
                secrets,
                publics,
                erase_token: hkdf32(
                    &erase,
                    b"",
                    format!("seal.backup.v2|erase|{index}").as_bytes(),
                ),
            }
        }
        pub fn erase(&self) -> [u8; 32] {
            Sha256::digest(self.erase_token).into()
        }
        pub fn sign(&self, message: &[u8; 32]) -> Vec<u8> {
            let mut out = Vec::with_capacity(SIGNATURE);
            for j in 0..256 {
                let bit = usize::from((message[j / 8] >> (7 - j % 8)) & 1);
                out.extend_from_slice(&self.secrets[2 * j + bit]);
                out.extend_from_slice(&self.publics[2 * j + 1 - bit]);
            }
            out
        }
        /// A signed write of `data` (one bucket) to this slot.
        pub fn write(&self, data: Vec<u8>) -> Write {
            let erase = self.erase();
            let signature = self.sign(&message(&self.id, &erase, &data));
            Write::new(self.id, data, signature, erase).unwrap()
        }
        pub fn body(&self, data: &[u8]) -> Vec<u8> {
            let erase = self.erase();
            serde_json::to_vec(&json!({
                "data": base64::encode(data),
                "signature": base64::encode(&self.sign(&message(&self.id, &erase, data))),
                "erase": hex::encode(erase),
            }))
            .unwrap()
        }
    }
    const PRF: [u8; 32] = [7; 32];

    #[test]
    fn slot_ids_match_the_app() {
        // apps/web/src/account-backup-crypto.test.ts, "matches the relayer's vector".
        assert_eq!(
            hex::encode(SlotKey::new(&PRF, 0).id),
            "fc03b47fdfed2b7037b5b2c3749be387bf1e2df4ebf1648cc13da7e266d1e9f6"
        );
        assert_eq!(
            hex::encode(SlotKey::new(&PRF, 1).id),
            "b805df4c406a943e6ab32ee973ff51bf43e4ba413e94b5d3d35bd219f30c16e7"
        );
    }

    #[test]
    fn every_write_even_the_first_must_be_signed_by_its_slot_key() {
        let key = SlotKey::new(&PRF, 3);
        let data = vec![5; BUCKET];
        let erase = key.erase();
        let signature = key.sign(&message(&key.id, &erase, &data));
        assert!(Write::new(key.id, data.clone(), signature.clone(), erase).is_ok());
        // A squatter: a valid signature, by another slot's key (or another owner's).
        for other in [SlotKey::new(&PRF, 4), SlotKey::new(&[8; 32], 3)] {
            let forged = other.sign(&message(&key.id, &erase, &data));
            assert_eq!(
                Write::new(key.id, data.clone(), forged, erase),
                Err(Refusal::Unsigned)
            );
        }
        // The signature covers the data and the erase commitment.
        let mut changed = data.clone();
        changed[9] ^= 1;
        assert_eq!(
            Write::new(key.id, changed, signature.clone(), erase),
            Err(Refusal::Unsigned)
        );
        assert_eq!(
            Write::new(key.id, data.clone(), signature.clone(), [0; 32]),
            Err(Refusal::Unsigned)
        );
        for offset in [0, 31, 32, 63, SIGNATURE - 1] {
            let mut bad = signature.clone();
            bad[offset] ^= 1;
            assert_eq!(
                Write::new(key.id, data.clone(), bad, erase),
                Err(Refusal::Unsigned)
            );
        }
        // One size only, and a whole signature.
        for size in [0, 65_536, BUCKET - 1, BUCKET + 1, 4_194_304] {
            assert_eq!(
                Write::new(key.id, vec![5; size], signature.clone(), erase),
                Err(Refusal::Malformed),
                "{size}"
            );
        }
        assert_eq!(
            Write::new(key.id, data.clone(), signature[1..].to_vec(), erase),
            Err(Refusal::Malformed)
        );
        // The wire form: exactly these fields, canonical encodings.
        let id = hex::encode(key.id);
        let body = key.body(&data);
        assert_eq!(Write::parse(&id, &body).unwrap().data, data);
        assert_eq!(
            Write::parse(&hex::encode(SlotKey::new(&PRF, 5).id), &body),
            Err(Refusal::Unsigned)
        );
        let mut value: Value = serde_json::from_slice(&body).unwrap();
        value["version"] = json!(1);
        assert_eq!(
            Write::parse(&id, &serde_json::to_vec(&value).unwrap()),
            Err(Refusal::Malformed)
        );
        let mut value: Value = serde_json::from_slice(&body).unwrap();
        value["erase"] = json!(hex::encode(erase).to_uppercase());
        assert_eq!(
            Write::parse(&id, &serde_json::to_vec(&value).unwrap()),
            Err(Refusal::Malformed)
        );
        assert_eq!(
            Write::parse(&id.to_uppercase(), &body),
            Err(Refusal::Malformed)
        );
        assert_eq!(
            Write::parse(&id, &vec![b' '; MAX_BODY + 1]),
            Err(Refusal::Malformed)
        );
    }

    #[test]
    fn answers_carry_no_time_order_or_owner() {
        let key = SlotKey::new(&PRF, 6);
        let write = key.write(vec![1; BUCKET]);
        let id = hex::encode(key.id);
        let stored = Slot::Stored {
            data: write.data.clone(),
            signature: write.signature.clone(),
            erase: write.erase,
        };
        let answer = stored.to_json(&id);
        let mut fields: Vec<_> = answer.as_object().unwrap().keys().cloned().collect();
        fields.sort();
        assert_eq!(
            fields,
            ["data", "erase", "format", "id", "signature", "state"]
        );
        let erased = Slot::Erased {
            token: key.erase_token,
        };
        let mut fields: Vec<_> = erased
            .to_json(&id)
            .as_object()
            .unwrap()
            .keys()
            .cloned()
            .collect();
        fields.sort();
        assert_eq!(fields, ["format", "id", "state", "token"]);
        // A peer's answer is kept only if it verifies like a write.
        assert_eq!(Slot::from_json(&id, &answer).unwrap(), stored);
        assert_eq!(Slot::from_json(&id, &erased.to_json(&id)).unwrap(), erased);
        let mut tampered = answer.clone();
        tampered["data"] = json!(base64::encode(&vec![2; BUCKET]));
        assert!(Slot::from_json(&id, &tampered).is_err());
        let elsewhere = hex::encode(SlotKey::new(&PRF, 7).id);
        assert!(Slot::from_json(&elsewhere, &answer).is_err());
        let mut legacy = answer;
        legacy["format"] = json!("seal-backup-v1");
        assert!(Slot::from_json(&id, &legacy).is_err());
    }

    #[test]
    fn base64_is_standard_padded_and_canonical() {
        for bytes in [&b""[..], b"f", b"fo", b"foo", b"foob", b"fooba", b"foobar"] {
            assert_eq!(base64::decode(&base64::encode(bytes)).unwrap(), bytes);
        }
        assert_eq!(base64::encode(b"foobar"), "Zm9vYmFy");
        assert_eq!(base64::encode(b"fo"), "Zm8=");
        assert_eq!(base64::encode(&[0xfb, 0xff]), "+/8=");
        for bad in ["Zm8", "Zm9=", "Z===", "Zm8=Zm8=", "Zm-v", "Zm8 ", "=Zm8"] {
            assert!(base64::decode(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn ids_are_lowercase_sha256_hex() {
        assert!(valid_id(&hex::encode([0xab; 32])));
        assert!(!valid_id(&hex::encode([0xab; 32]).to_uppercase()));
        assert!(!valid_id(&format!("0x{}", hex::encode([0xab; 31]))));
        assert!(!valid_id("info"));
        assert!(!valid_id("index"));
    }

    use crate::{
        tests::support,
        transport::{
            api::{self, Api},
            backup::Backups,
        },
    };
    use axum::{
        body::{self, Body},
        extract::ConnectInfo,
        http::{Request, StatusCode},
    };
    use std::{net::SocketAddr, sync::Arc};
    use tower::ServiceExt;

    fn request(method: &str, path: &str, body: Vec<u8>, work: Option<&str>) -> Request<Body> {
        let mut r = Request::builder()
            .method(method)
            .uri(path)
            .header("origin", "https://app.sealpool.app")
            .header("content-type", "application/json");
        if let Some(work) = work {
            r = r.header("x-seal-work", work);
        }
        let mut r = r.body(Body::from(body)).unwrap();
        r.extensions_mut().insert(ConnectInfo(
            "127.0.0.1:12345".parse::<SocketAddr>().unwrap(),
        ));
        r
    }
    async fn read(response: axum::response::Response) -> (StatusCode, Value) {
        let status = response.status();
        let bytes = body::to_bytes(response.into_body(), 16 << 20)
            .await
            .unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }
    /// Every key anywhere in an answer, so a time or an order can't hide in a nested object.
    fn keys(value: &Value, out: &mut Vec<String>) {
        match value {
            Value::Object(map) => {
                for (key, value) in map {
                    out.push(key.to_lowercase());
                    keys(value, out);
                }
            }
            Value::Array(items) => items.iter().for_each(|v| keys(v, out)),
            _ => {}
        }
    }
    pub(crate) fn assert_no_time_or_order(value: &Value) {
        const WORDS: [&str; 11] = [
            "time", "stored", "updated", "created", "sequence", "next", "after", "hasmore",
            "entries", "latest", "cursor",
        ];
        let mut all = Vec::new();
        keys(value, &mut all);
        for key in all {
            let timed = key.ends_with("at") && key != "format";
            let ordered = WORDS.iter().any(|word| key.contains(word));
            assert!(!timed && !ordered, "{key} in {value}");
        }
    }

    #[tokio::test]
    async fn the_api_has_no_index_and_no_times() {
        let (rpc, _, server) = support::mock().await;
        let pool =
            crate::storage::db::lazy_pool("postgresql://x:y@127.0.0.1:1/test?sslmode=require")
                .unwrap();
        let mut api = Api::new(support::config(), rpc, pool.clone(), [7; 32], [8; 32]);
        api.backup = Some(Backups::new(
            Store {
                pool,
                max_bytes: None,
            },
            vec![],
        ));
        let app = api::router(Arc::new(api));
        let send =
            |method: &str, path: &str| app.clone().oneshot(request(method, path, vec![], None));
        // No index, under its old name or any other: slots are never listed.
        for path in [
            "/backup/index",
            "/backup/index?after=0&limit=10",
            "/backup/v1/index",
            &format!("/backup/{}/1", hex::encode([1; 32])),
            "/backup/",
        ] {
            let (status, value) = read(send("GET", path).await.unwrap()).await;
            assert_ne!(status, StatusCode::OK, "{path}");
            assert!(value.get("entries").is_none(), "{path}");
        }
        let (status, info) = read(send("GET", "/backup/info").await.unwrap()).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(info["format"], FORMAT);
        assert_eq!(info["bucket"], BUCKET);
        assert_no_time_or_order(&info);
        server.abort();
    }

    #[tokio::test]
    #[ignore = "Starts a disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
    async fn backup_postgres_repairs_the_old_version_check_and_preserves_copies() {
        let database = crate::tests::postgres::Database::start();
        let pool = database.pool();
        let client = pool.get().await.unwrap();
        let store = Store {
            pool: pool.clone(),
            max_bytes: None,
        };
        client.batch_execute(SCHEMA).await.unwrap();

        let key = SlotKey::new(&PRF, 0);
        let write = key.write(vec![1; BUCKET]);
        store.put(&write, None, 1).await.unwrap();
        let erased = SlotKey::new(&PRF, 1);
        store
            .put(&erased.write(vec![2; BUCKET]), None, 2)
            .await
            .unwrap();
        let erased_id = hex::encode(erased.id);
        store.erase(&erased_id, &erased.erase_token).await.unwrap();

        // Emulate a database initialized before the version constraint was updated.
        client
            .batch_execute(
                "\
            ALTER TABLE seal_backup.state DROP CONSTRAINT state_version_check;\
            UPDATE seal_backup.state SET version=1, total_bytes=0, max_bytes=2097152;\
            ALTER TABLE seal_backup.state ADD CONSTRAINT state_version_check CHECK (version=1);\
        ",
            )
            .await
            .unwrap();

        client.batch_execute(SCHEMA).await.unwrap();
        client.batch_execute(SCHEMA).await.unwrap();
        // Two 1 MiB payloads fit in 2 MiB, but the quota also counts both signatures.
        assert_eq!(
            store.health().await,
            json!({"readable": true, "writable": false})
        );
        let next = SlotKey::new(&PRF, 2).write(vec![3; BUCKET]);
        assert!(matches!(
            store.put(&next, None, 3).await,
            Err(PutError::Full)
        ));
        let state = client
            .query_one(
                "SELECT version,total_bytes,max_bytes FROM seal_backup.state WHERE id",
                &[],
            )
            .await
            .unwrap();
        assert_eq!(state.get::<_, i32>(0), 2);
        assert_eq!(state.get::<_, i64>(1), (BUCKET + SIGNATURE) as i64);
        assert_eq!(state.get::<_, i64>(2), 2_097_152);
        assert_eq!(
            store.get(&hex::encode(key.id)).await.unwrap(),
            Some(Slot::Stored {
                data: write.data,
                signature: write.signature,
                erase: write.erase
            })
        );
        assert_eq!(
            store.get(&erased_id).await.unwrap(),
            Some(Slot::Erased {
                token: erased.erase_token
            })
        );
        // Raising the database budget to exactly two signed copies restores writes.
        let capacity = 2 * (BUCKET + SIGNATURE) as i64;
        client
            .execute(
                "UPDATE seal_backup.state SET max_bytes=$1 WHERE id",
                &[&capacity],
            )
            .await
            .unwrap();
        assert_eq!(store.health().await["writable"], true);
        assert_eq!(store.put(&next, None, 4).await.unwrap(), Put::Stored);
        assert_eq!(store.health().await["writable"], false);
        assert!(
            client
                .execute("UPDATE seal_backup.state SET version=1", &[])
                .await
                .is_err()
        );
    }

    #[tokio::test]
    #[ignore = "Starts a disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
    async fn backup_postgres_slots_erasure_quota_single_use_work_and_http() {
        use crate::tests::postgres::Database;

        let database = Database::start();
        let pool = database.pool();
        let store = Store {
            pool: pool.clone(),
            max_bytes: None,
        };
        assert_eq!(store.health().await["readable"], false);
        let client = pool.get().await.unwrap();
        client.batch_execute(SCHEMA).await.unwrap();
        client.batch_execute(SCHEMA).await.unwrap();
        assert_eq!(store.health().await["writable"], true);
        let tables: Vec<String> = client
            .query(
                "SELECT relname::text FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE nspname='seal_backup' AND relkind IN ('r','S') ORDER BY 1",
                &[],
            )
            .await
            .unwrap()
            .iter()
            .map(|row| row.get(0))
            .collect();
        assert_eq!(tables, ["copies", "stamps", "state"]);
        let columns: Vec<String> = client
            .query(
                "SELECT column_name::text FROM information_schema.columns WHERE table_schema='seal_backup' AND table_name='copies' ORDER BY ordinal_position",
                &[],
            )
            .await
            .unwrap()
            .iter()
            .map(|row| row.get(0))
            .collect();
        assert_eq!(columns, ["id", "data", "signature", "erase", "token"]);
        assert_eq!(total(&client).await, 0);

        // Slots are written once; the same write again is a retry; two first writers race.
        let key = SlotKey::new(&PRF, 0);
        let (one, two) = (key.write(vec![1; BUCKET]), key.write(vec![2; BUCKET]));
        let (a, b) = tokio::join!(store.put(&one, None, 10), store.put(&two, None, 10));
        assert!(a.is_ok() != b.is_ok(), "exactly one first write wins");
        let (won, lost) = if a.is_ok() {
            (&one, &two)
        } else {
            (&two, &one)
        };
        assert!(matches!(store.put(won, None, 11).await, Ok(Put::Same)));
        assert!(matches!(
            store.put(lost, None, 11).await,
            Err(PutError::Refused(Refusal::Taken))
        ));
        let id = hex::encode(key.id);
        assert!(matches!(
            store.get(&id).await.unwrap(),
            Some(Slot::Stored { ref data, .. }) if *data == won.data
        ));
        async fn total(client: &deadpool_postgres::Object) -> i64 {
            client
                .query_one("SELECT total_bytes FROM seal_backup.state", &[])
                .await
                .unwrap()
                .get::<_, i64>(0)
        }
        assert_eq!(total(&client).await, (BUCKET + SIGNATURE) as i64);
        // Lowering an operator limit never discards data. Existing slots remain
        // readable and the owner can still erase them when new writes are off.
        let mut limited = store.clone();
        limited.max_bytes = Some(0);
        assert_eq!(
            limited.health().await,
            json!({"readable":true,"writable":false})
        );
        assert_eq!(
            limited.get(&id).await.unwrap(),
            store.get(&id).await.unwrap()
        );
        assert!(matches!(limited.put(won, None, 11).await, Ok(Put::Same)));
        let later = SlotKey::new(&PRF, 44).write(vec![4; BUCKET]);
        assert!(matches!(
            limited.put(&later, None, 11).await,
            Err(PutError::Full)
        ));
        limited.max_bytes = Some(2 * (BUCKET + SIGNATURE) as i64 - 1);
        assert_eq!(limited.health().await["writable"], false);
        assert!(matches!(
            limited.put(&later, None, 11).await,
            Err(PutError::Full)
        ));
        assert_eq!(total(&client).await, (BUCKET + SIGNATURE) as i64);
        limited.max_bytes = Some(0);
        // Erasing needs the slot's token; then the slot keeps only the token, and stays taken.
        assert_eq!(
            store.erase(&id, &[9; 32]).await,
            Err(EraseError::WrongToken)
        );
        limited.erase(&id, &key.erase_token).await.unwrap();
        limited.erase(&id, &key.erase_token).await.unwrap();
        assert_eq!(
            store.get(&id).await.unwrap(),
            Some(Slot::Erased {
                token: key.erase_token
            })
        );
        assert_eq!(total(&client).await, 0);
        assert!(matches!(
            store.put(won, None, 12).await,
            Err(PutError::Refused(Refusal::Taken))
        ));
        assert_eq!(
            store.erase(&hex::encode([3; 32]), &[0; 32]).await,
            Err(EraseError::Missing)
        );
        // One full slot fits at the exact local budget. A second writer, even on
        // another connection, sees the same locked counter.
        limited.max_bytes = Some((BUCKET + SIGNATURE) as i64);
        assert_eq!(limited.health().await["writable"], true);
        let ka = SlotKey::new(&PRF, 45);
        let kb = SlotKey::new(&PRF, 46);
        let (wa, wb) = (ka.write(vec![4; BUCKET]), kb.write(vec![5; BUCKET]));
        let (a, b) = tokio::join!(limited.put(&wa, None, 12), limited.put(&wb, None, 12));
        let owner = match (a, b) {
            (Ok(_), Err(PutError::Full)) => ka,
            (Err(PutError::Full), Ok(_)) => kb,
            _ => panic!("one new slot fits the operator budget"),
        };
        assert_eq!(limited.health().await["writable"], false);
        limited
            .erase(&hex::encode(owner.id), &owner.erase_token)
            .await
            .unwrap();
        assert_eq!(total(&client).await, 0);
        // A full relayer refuses growth.
        client
            .execute("UPDATE seal_backup.state SET max_bytes=1", &[])
            .await
            .unwrap();
        limited.max_bytes = Some(i64::MAX);
        assert_eq!(limited.health().await["writable"], false);
        assert!(matches!(
            limited.put(&later, None, 13).await,
            Err(PutError::Full)
        ));
        let next = SlotKey::new(&PRF, 1);
        assert!(matches!(
            store.put(&next.write(vec![3; BUCKET]), None, 13).await,
            Err(PutError::Full)
        ));
        assert!(store.get(&hex::encode(next.id)).await.unwrap().is_none());
        client
            .execute("UPDATE seal_backup.state SET max_bytes=8589934592", &[])
            .await
            .unwrap();
        // A proof of work is spent once, and forgotten once its challenge expired.
        let stamp = [3u8; 32];
        store
            .put(&next.write(vec![3; BUCKET]), Some((&stamp, 99)), 14)
            .await
            .unwrap();
        let third = SlotKey::new(&PRF, 2).write(vec![4; BUCKET]);
        assert!(matches!(
            store.put(&third, Some((&stamp, 99)), 15).await,
            Err(PutError::Reused)
        ));
        store.put(&third, Some((&stamp, 200)), 100).await.unwrap();

        // HTTP: proof of work, signed writes only, reads, erasure, format 1 reads, no times.
        let (rpc, _, server) = support::mock().await;
        let mut api = Api::new(support::config(), rpc, pool.clone(), [7; 32], [8; 32]);
        api.backup = Some(Backups::new(
            store.clone(),
            vec!["https://peer.example".into()],
        ));
        let app = api::router(Arc::new(api));
        let solves = |work: &str, path: &str, body: &[u8]| {
            let (token, nonce) = work.rsplit_once(':').unwrap();
            let mut h = Sha256::new();
            h.update(format!("seal.admission:{token}:{path}:"));
            h.update(Sha256::digest(body));
            h.update(format!(":{nonce}"));
            h.finalize()[0] < 16
        };
        let solve = |token: &str, path: &str, body: &[u8]| {
            (u64::from(rand::random::<u32>()) << 32..)
                .map(|n| format!("{token}:{n:024x}"))
                .find(|work| solves(work, path, body))
                .unwrap()
        };
        let send = |method: &'static str, path: String, body: Vec<u8>, work: Option<String>| {
            app.clone()
                .oneshot(request(method, &path, body, work.as_deref()))
        };
        let (status, info) = read(
            send("GET", "/backup/info".into(), vec![], None)
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(info["format"], FORMAT);
        assert_eq!(info["peers"][0], "https://peer.example");
        assert_no_time_or_order(&info);
        let fresh = SlotKey::new(&PRF, 10);
        let path = format!("/backup/{}", hex::encode(fresh.id));
        let write = fresh.body(&[6; BUCKET]);
        let (status, challenge) = read(
            send("POST", path.clone(), write.clone(), None)
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::PRECONDITION_REQUIRED);
        let admission = challenge["admission"]["token"].as_str().unwrap().to_owned();
        // A squatter's write, however much work it brings: refused, and the slot stays free.
        let squat = SlotKey::new(&[9; 32], 10).body(&[6; BUCKET]);
        let work = solve(&admission, &path, &squat);
        let (status, _) = read(send("POST", path.clone(), squat, Some(work)).await.unwrap()).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let work = solve(&admission, &path, &write);
        let (status, stored) = read(
            send("POST", path.clone(), write.clone(), Some(work))
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(stored, json!({"stored": true}));
        // A retry, with fresh work: the same answer.
        let work = solve(&admission, &path, &write);
        let (status, _) = read(
            send("POST", path.clone(), write.clone(), Some(work))
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let other = fresh.body(&[7; BUCKET]);
        let work = solve(&admission, &path, &other);
        let (status, _) = read(send("POST", path.clone(), other, Some(work)).await.unwrap()).await;
        assert_eq!(status, StatusCode::CONFLICT);
        let (status, slot) = read(send("GET", path.clone(), vec![], None).await.unwrap()).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(slot["state"], "stored");
        assert_no_time_or_order(&slot);
        assert_eq!(
            base64::decode(slot["data"].as_str().unwrap()).unwrap(),
            vec![6; BUCKET]
        );
        // Erasure, by token: no work needed, a wrong token refused.
        let erase = |token: [u8; 32]| {
            send(
                "POST",
                format!("{path}/erase"),
                serde_json::to_vec(&json!({"token": hex::encode(token)})).unwrap(),
                None,
            )
        };
        assert_eq!(
            erase([1; 32]).await.unwrap().status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            erase(fresh.erase_token).await.unwrap().status(),
            StatusCode::OK
        );
        let (_, slot) = read(send("GET", path.clone(), vec![], None).await.unwrap()).await;
        assert_eq!(slot["state"], "erased");
        assert_eq!(slot["token"], hex::encode(fresh.erase_token));
        let (status, _) = read(
            send(
                "GET",
                format!("/backup/{}?local", hex::encode([9; 32])),
                vec![],
                None,
            )
            .await
            .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let (status, _) = read(
            send("GET", "/backup/index?after=0&limit=10".into(), vec![], None)
                .await
                .unwrap(),
        )
        .await;
        assert_ne!(status, StatusCode::OK);
        server.abort();
        pool.close();
    }
}
