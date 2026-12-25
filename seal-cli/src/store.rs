//! The wallet file (`--db`): one account on one pool, encrypted under a key derived from the
//! signing key. It holds the account's words (or a raw spending key), the pool's settled logs and
//! what the chain and the words cannot rebuild: notes received or made under keys of their own,
//! the precommitments handed out, payments sent to other keys, intents and RFQ legs, and the
//! payments and raw-key deposits on their way.
//!
//! ```text
//! file  = {"format": "seal-cli-wallet", "stack": "hash-based", "chainId", "pool",
//!          "nonce": base64 (12 bytes), "ciphertext": base64 (AES-256-GCM of the state)}
//! key   = HKDF-SHA256(signing key, "seal.cli.wallet", "wallet|<chainId>|<pool>")
//! aad   = "seal-cli-wallet|hash-based|<chainId>|<pool>"
//! state = State below, as JSON
//! ```
//!
//! `account export` writes, and `account import` reads, the account file the web app writes too
//! (docs/protocol/ACCOUNT_STATE.md): the account document under the words' vault key, one entry
//! per pool. The CLI exports its pool's entry and imports the entry of its pool from a file that may
//! hold others.

use std::{
    collections::BTreeMap,
    fs::{self, File},
    path::{Path, PathBuf},
};

use aes_gcm::{
    Aes256Gcm, KeyInit, Nonce,
    aead::{Aead, Payload},
};
use alloy::primitives::{Address, B256, U256};
use anyhow::{Context, Result, anyhow, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use hkdf::Hkdf;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::Sha256;
use zeroize::Zeroizing;

use crate::{
    util::{random_bytes, write_private, writer_lock},
    wallet::SENT_GRACE_SECONDS,
};

pub const FORMAT: &str = "seal-cli-wallet";
/// The account file, shared with the web app.
pub const ACCOUNT_FORMAT: &str = "seal-account";
pub const STACK: &str = "hash-based";
const ACCOUNT_AAD: &str = "seal-account|hash-based";
/// The account a wallet holds.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Secret {
    /// The 24 recovery words: every key and note secret derives from them.
    Words(String),
    /// A raw spending key (8 canonical KoalaBear elements), such as a relayer's fee account. Its
    /// notes are only in this wallet.
    RawKey([u32; 8]),
}

/// The block up to which the pool's logs are saved, and its hash (a reorganised block resets).
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Cursor {
    pub block: u64,
    pub hash: B256,
}

/// A decoded pool log.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", tag = "event")]
pub enum Event {
    PositionRegistered {
        id: U256,
        token: Address,
        mode: u8,
    },
    Deposit {
        position: U256,
        cm: B256,
        index: u32,
        amount: U256,
        shares: U256,
        hint: B256,
    },
    RootCommitted {
        root: B256,
        leaves: u32,
    },
    Transact {
        nf: [B256; 2],
        cm: [B256; 3],
        first_index: u32,
        memo_hash: B256,
        hint: B256,
    },
    Consolidate {
        nf: [B256; 8],
        cm: B256,
        index: u32,
        memo_hash: B256,
        hint: B256,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Log {
    pub block: u64,
    pub tx: B256,
    #[serde(flatten)]
    pub event: Event,
}

/// A pending note's opening (docs/hash-based/SPEC.md §1.7).
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PendingRecord {
    pub recipient_pk: B256,
    pub refund_pk: B256,
    pub rho: [u32; 7],
}

/// A note the words do not rebuild: received from someone else, paid to a precommitment the
/// wallet handed out, held by a key of its own (a payment link), or made by a raw-key account.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NoteRecord {
    pub position: B256,
    pub shares: String,
    pub cm: B256,
    /// The ordinary note's blinding, under `sk` or the account's key.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blind: Option<[u32; 7]>,
    /// The note's key when it is not the account's (a payment link's one-time key).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sk: Option<[u32; 8]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending: Option<PendingRecord>,
    /// Where it came from: received, direct, rfq, link, fee, change.
    pub source: String,
}

/// A precommitment handed out (`request.rho` of a random nonce): RFQ and direct payments.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    /// The 16-byte nonce, hex (the account file spells it with 0x).
    pub nonce: String,
    pub pre: B256,
    pub purpose: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub position: Option<B256>,
    /// An RFQ precommitment reserves its order until this chain time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub until: Option<u64>,
}

/// A pending payment this account sent: what a refund, or writing the file again, needs.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SentPayment {
    pub kind: String,
    pub position: B256,
    pub shares: String,
    pub cm: B256,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending: Option<PendingRecord>,
    /// A direct payment's precommitment.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub precommitment: Option<B256>,
    /// A direct payment's blind, drawn for it (memo role 6).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blind: Option<[u32; 7]>,
    /// A payment link's spending key.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link_sk: Option<[u32; 8]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memo: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tx: Option<B256>,
}

/// A payment this wallet signed and broadcast without seeing it land: kept from before the
/// broadcast until the payment is on chain, or a day after it can no longer land
/// (`Wallet::settle`). Only in this wallet file, never in the account file.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Sending {
    /// The payment's commitment: its `sent` record's.
    pub cm: B256,
    /// The transaction, signed before the broadcast.
    pub tx: B256,
    /// The proof's expiry, in chain time: the pool refuses the transaction after it.
    pub expiry: u64,
    /// A receipt reported the transaction reverted. New payments no longer wait for it, but its
    /// records stay like any other's: that receipt is one RPC's answer, and a reorganisation can
    /// still include the transaction.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub reverted: bool,
}

/// A raw-key deposit sent and not yet seen in a `Deposit` log: the note's blinding, which nothing
/// else holds. Its shares, and so its commitment, are known once it lands (`Wallet::settle`). It
/// stays until a `Deposit` log of its position holds that commitment, whichever transaction
/// carried it, or until it can never land (`Depositing::superseded`). A receipt reporting the
/// transaction reverted does not remove it: that is one RPC's answer, and a reorganisation can
/// still include the transaction.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Depositing {
    pub position: B256,
    pub blind: [u32; 7],
    pub tx: B256,
    /// The account that signed `tx`, and its nonce: once a transaction that landed has used the
    /// nonce, and the logs to the same block hold no such deposit, it can never land.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender: Option<Address>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nonce: Option<u64>,
    /// The chain time a sync first found the nonce used.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub used: Option<u64>,
}

impl Depositing {
    /// Whether the deposit, which the logs to the synced block do not show, can never land: a
    /// transaction of its sender that landed by that block has used its nonce (`nonces`, the
    /// transaction counts read at it), and has for `SENT_GRACE_SECONDS`, past any
    /// reorganisation. Notes when the nonce was first found used, and forgets it if a later count
    /// is lower again. One saved without its nonce, or whose count was not read, stays.
    pub fn superseded(&mut self, nonces: &BTreeMap<Address, u64>, now: u64) -> bool {
        let (Some(sender), Some(nonce)) = (self.sender, self.nonce) else {
            return false;
        };
        let Some(&count) = nonces.get(&sender) else {
            return false;
        };
        if count <= nonce {
            self.used = None;
            return false;
        }
        let used = *self.used.get_or_insert(now);
        now > used.saturating_add(SENT_GRACE_SECONDS)
    }
}

/// An intent this account proved: its terms and proof, and the notes it holds.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IntentRecord {
    pub id: B256,
    pub adapter: Address,
    pub intent: Value,
    /// Nullifiers of the notes it spends.
    pub nullifiers: Vec<B256>,
    pub receive_pre: B256,
    pub expires_at: u64,
    /// The cancelling transaction; zero while the cancellation is on its way ("pending" in the
    /// account file).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancelled: Option<B256>,
}

/// A proved RFQ leg: its notes stay reserved until its deadline.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LegRecord {
    pub trade_hash: B256,
    pub deadline: u64,
    pub nullifiers: Vec<B256>,
    /// The note the counterparty pays this account, where known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub receives: Option<B256>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct State {
    pub secret: Option<Secret>,
    pub cursor: Option<Cursor>,
    #[serde(default)]
    pub logs: Vec<Log>,
    #[serde(default)]
    pub notes: Vec<NoteRecord>,
    #[serde(default)]
    pub requests: Vec<Request>,
    #[serde(default)]
    pub sent: Vec<SentPayment>,
    #[serde(default)]
    pub intents: Vec<IntentRecord>,
    #[serde(default)]
    pub legs: Vec<LegRecord>,
    /// Short-lived private offers only. A proved leg and its incoming note
    /// are backed up separately in the standard account document.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub open_quotes: Vec<Value>,
    /// Actions in flight and announced payments, as the web app records them: kept and passed on
    /// whole, so an export of this wallet loses none of them.
    #[serde(default)]
    pub in_flight: Vec<Value>,
    #[serde(default)]
    pub announced: Vec<Value>,
    /// Pool logs whose memos the web app read.
    #[serde(default)]
    pub memos_scanned: u64,
    /// Payments and raw-key deposits this wallet sent and has not yet seen land.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sending: Vec<Sending>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub depositing: Vec<Depositing>,
}

impl State {
    /// Adds what `other` holds (an imported copy of the same account), by the account document's
    /// rules (docs/protocol/ACCOUNT_STATE.md#merging): each record keyed, two copies of one record
    /// joined, so merging a copy again changes nothing.
    pub fn merge(&mut self, other: State) {
        fn join<T>(
            a: &mut Vec<T>,
            b: Vec<T>,
            key: impl Fn(&T) -> String,
            both: impl Fn(&mut T, T),
        ) {
            for x in b {
                match a.iter_mut().find(|y| key(y) == key(&x)) {
                    Some(y) => both(y, x),
                    None => a.push(x),
                }
            }
        }
        let size = |n: &NoteRecord| {
            [n.blind.is_some(), n.sk.is_some(), n.pending.is_some()]
                .iter()
                .filter(|x| **x)
                .count()
        };
        join(
            &mut self.notes,
            other.notes,
            |n| hex::encode(n.cm),
            |a, b| {
                if size(&b) > size(a) {
                    *a = b;
                }
            },
        );
        join(
            &mut self.requests,
            other.requests,
            |r| bare(&r.nonce),
            |a, b| {
                a.until = a.until.max(b.until);
                a.position = a.position.or(b.position);
            },
        );
        join(
            &mut self.sent,
            other.sent,
            |s| hex::encode(s.cm),
            |a, b| {
                a.tx = a.tx.or(b.tx);
                a.memo = a.memo.take().or(b.memo);
            },
        );
        let rank = |c: &Option<B256>| match c {
            None => 0,
            Some(t) if t.is_zero() => 1,
            Some(_) => 2,
        };
        join(
            &mut self.intents,
            other.intents,
            |i| hex::encode(i.id),
            |a, b| {
                if rank(&b.cancelled) > rank(&a.cancelled) {
                    a.cancelled = b.cancelled;
                }
            },
        );
        join(
            &mut self.legs,
            other.legs,
            |l| hex::encode(l.trade_hash),
            |a, b| {
                a.receives = a.receives.or(b.receives);
            },
        );
        join(
            &mut self.in_flight,
            other.in_flight,
            |r| r["id"].as_str().unwrap_or_default().to_lowercase(),
            |a, b| *a = merge_in_flight(a, &b),
        );
        join(
            &mut self.announced,
            other.announced,
            |r| r["cm"].as_str().unwrap_or_default().to_lowercase(),
            |_, _| {},
        );
        let held: Vec<String> = self
            .notes
            .iter()
            .map(|n| n.cm)
            .chain(self.sent.iter().map(|s| s.cm))
            .map(|cm| cm.to_string().to_lowercase())
            .collect();
        self.announced
            .retain(|r| !held.contains(&r["cm"].as_str().unwrap_or_default().to_lowercase()));
        self.memos_scanned = self.memos_scanned.min(other.memos_scanned);
    }

    /// Saves a payment before it is sent: one proved again replaces its earlier record, as the
    /// app's `keepSent` does.
    pub fn keep_sent(&mut self, sent: SentPayment) {
        self.sent.retain(|s| s.cm != sent.cm);
        self.sent.push(sent);
    }

    /// Records a note unless the wallet holds it already.
    pub fn add_note(&mut self, note: NoteRecord) {
        if !self
            .notes
            .iter()
            .any(|n| n.cm == note.cm && n.pending == note.pending && n.sk == note.sk)
        {
            self.notes.push(note);
        }
    }
}

/// An open wallet: its file, held locked for the command, and its key.
pub struct Store {
    path: PathBuf,
    writer: Option<File>,
    key: Zeroizing<[u8; 32]>,
    aad: String,
    chain_id: u64,
    pool: Address,
}

fn hkdf32(ikm: &[u8], salt: &str, info: &str) -> Zeroizing<[u8; 32]> {
    let mut out = Zeroizing::new([0u8; 32]);
    Hkdf::<Sha256>::new(Some(salt.as_bytes()), ikm)
        .expand(info.as_bytes(), out.as_mut())
        .expect("32-byte HKDF output");
    out
}

/// AES-256-GCM of `plain` under `key`, as `{nonce, ciphertext}` beside `header`.
fn seal(key: &[u8; 32], aad: &str, mut header: Value, plain: &[u8]) -> Result<Vec<u8>> {
    let nonce = random_bytes::<12>();
    let ciphertext = Aes256Gcm::new(key.into())
        .encrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: plain,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| anyhow!("encryption failed"))?;
    header["nonce"] = json!(STANDARD.encode(nonce));
    header["ciphertext"] = json!(STANDARD.encode(ciphertext));
    Ok(serde_json::to_vec(&header)?)
}

fn open(key: &[u8; 32], aad: &str, file: &Value) -> Result<Zeroizing<Vec<u8>>> {
    let field = |name: &str| -> Result<Vec<u8>> {
        STANDARD
            .decode(file[name].as_str().with_context(|| format!("no {name}"))?)
            .with_context(|| format!("invalid {name}"))
    };
    let nonce = field("nonce")?;
    ensure!(nonce.len() == 12, "invalid nonce");
    let plain = Aes256Gcm::new(key.into())
        .decrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: &field("ciphertext")?,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| anyhow!("the key does not open this file"))?;
    Ok(Zeroizing::new(plain))
}

impl Store {
    /// Opens (or prepares to create) the wallet at `path` for one pool, with the key derived from
    /// `signing_key`. The file stays locked until the store is dropped.
    pub fn open(path: &Path, signing_key: &[u8; 32], chain_id: u64, pool: Address) -> Result<Self> {
        let lock_path = PathBuf::from(format!("{}.lock", path.display()));
        let lock = writer_lock(&lock_path, std::time::Duration::from_secs(5))
            .with_context(|| format!("cannot lock {}", lock_path.display()))?;
        let mut store = Self::reader(path, signing_key, chain_id, pool);
        store.writer = Some(lock);
        Ok(store)
    }

    /// File replacements are atomic. The local viewer may read a complete
    /// snapshot without taking a writer lock or saving its own sync cursor.
    pub fn reader(path: &Path, signing_key: &[u8; 32], chain_id: u64, pool: Address) -> Self {
        let place = format!("{chain_id}|{}", pool.to_string().to_lowercase());
        Self {
            path: path.to_owned(),
            writer: None,
            key: hkdf32(signing_key, "seal.cli.wallet", &format!("wallet|{place}")),
            aad: format!("{FORMAT}|{STACK}|{place}"),
            chain_id,
            pool,
        }
    }

    /// The saved state, or an empty one when the file does not exist yet.
    pub fn load(&self) -> Result<State> {
        let bytes = match fs::read(&self.path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(State::default()),
            Err(e) => {
                return Err(e).with_context(|| format!("cannot read {}", self.path.display()));
            }
        };
        let file: Value = serde_json::from_slice(&bytes)
            .with_context(|| format!("{} is not a wallet file", self.path.display()))?;
        ensure!(
            file["format"] == FORMAT && file["stack"] == STACK,
            "{} is not a wallet file of this CLI",
            self.path.display()
        );
        ensure!(
            file["chainId"] == self.chain_id
                && file["pool"].as_str().map(str::to_lowercase)
                    == Some(self.pool.to_string().to_lowercase()),
            "{} belongs to another pool: give another --db",
            self.path.display()
        );
        let plain = open(&self.key, &self.aad, &file).with_context(|| {
            format!(
                "cannot open {}: another signing key wrote it",
                self.path.display()
            )
        })?;
        serde_json::from_slice(&plain).context("invalid wallet state")
    }

    pub fn save(&self, state: &State) -> Result<()> {
        ensure!(self.writer.is_some(), "the wallet snapshot is read-only");
        let plain = Zeroizing::new(serde_json::to_vec(state)?);
        let header = json!({"format":FORMAT,"stack":STACK,"chainId":self.chain_id,
            "pool":self.pool.to_string().to_lowercase()});
        write_private(&self.path, &seal(&self.key, &self.aad, header, &plain)?)
    }
}

/// Hex without its 0x, lowercase: how the CLI keeps a nonce or a memo.
fn bare(text: &str) -> String {
    text.strip_prefix("0x").unwrap_or(text).to_lowercase()
}

/// The order an action in flight moves in: a copy further along wins.
const IN_FLIGHT_ORDER: [&str; 6] = [
    "proved",
    "submitted",
    "broadcast",
    "expired",
    "replaced",
    "mined",
];

/// Two copies of one action in flight, as the SDK's `mergeInFlight` joins them.
fn merge_in_flight(a: &Value, b: &Value) -> Value {
    let order = |r: &Value| {
        IN_FLIGHT_ORDER
            .iter()
            .position(|s| r["state"] == *s)
            .unwrap_or(0)
    };
    let (low, high) = if order(a) <= order(b) { (a, b) } else { (b, a) };
    let mut out = low.clone();
    for (key, value) in high.as_object().into_iter().flatten() {
        out[key] = value.clone();
    }
    for key in [
        "transactionHash",
        "replacedBy",
        "request",
        "quoteId",
        "relayer",
    ] {
        if high.get(key).is_none_or(Value::is_null)
            && let Some(v) = low.get(key).filter(|v| !v.is_null())
        {
            out[key] = v.clone();
        }
    }
    if a["state"] == b["state"] {
        let theirs = b["notes"].as_array().cloned().unwrap_or_default();
        let kept: Vec<Value> = a["notes"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|n| theirs.contains(n))
            .cloned()
            .collect();
        out["notes"] = json!(kept);
    }
    let time = |r: &Value, k: &str| r[k].as_u64().unwrap_or_default();
    out["createdAt"] = json!(time(a, "createdAt").min(time(b, "createdAt")));
    out["updatedAt"] = json!(time(a, "updatedAt").max(time(b, "updatedAt")));
    out
}

/// Note sources an account file carries: the rest belong to raw-key accounts, which have no words
/// to export with.
const PORTABLE_SOURCES: [&str; 4] = ["received", "direct", "rfq", "link"];

/// This pool's state as the account document spells it: integers as decimal strings, digests and
/// nonces as 0x hex, a pending cancellation as "pending".
pub fn document_state(state: &State) -> Result<Value> {
    let notes: Vec<&NoteRecord> = state
        .notes
        .iter()
        .filter(|n| PORTABLE_SOURCES.contains(&n.source.as_str()))
        .collect();
    let requests: Vec<Value> = state
        .requests
        .iter()
        .map(|r| {
            let mut v = serde_json::to_value(r)?;
            v["nonce"] = json!(format!("0x{}", bare(&r.nonce)));
            Ok(v)
        })
        .collect::<Result<_>>()?;
    let sent: Vec<Value> = state
        .sent
        .iter()
        .map(|p| {
            let mut v = serde_json::to_value(p)?;
            if let Some(memo) = &p.memo {
                v["memo"] = json!(format!("0x{}", bare(memo)));
            }
            Ok(v)
        })
        .collect::<Result<_>>()?;
    let intents: Vec<Value> = state
        .intents
        .iter()
        .map(|i| {
            let mut v = serde_json::to_value(i)?;
            for key in ["auctionStart", "auctionEnd", "expiresAt"] {
                if let Some(n) = v["intent"]["terms"][key].as_u64() {
                    v["intent"]["terms"][key] = json!(n.to_string());
                }
            }
            if i.cancelled.is_some_and(|t| t.is_zero()) {
                v["cancelled"] = json!("pending");
            }
            Ok(v)
        })
        .collect::<Result<_>>()?;
    Ok(json!({
        "notes": notes, "requests": requests, "sent": sent, "intents": intents,
        "legs": state.legs, "inFlight": state.in_flight, "announced": state.announced,
        "memosScanned": state.memos_scanned,
    }))
}

/// A pool's state from the account document, checked: each record parses into the CLI's own.
pub fn state_from_document(value: &Value) -> Result<State> {
    let object = value.as_object().context("a pool's state is an object")?;
    for key in object.keys() {
        ensure!(
            [
                "notes",
                "requests",
                "sent",
                "intents",
                "legs",
                "inFlight",
                "announced",
                "memosScanned"
            ]
            .contains(&key.as_str()),
            "unknown field {key} in a pool's state"
        );
    }
    let list = |key: &str| -> Vec<Value> { value[key].as_array().cloned().unwrap_or_default() };
    let parse = |key: &str| -> Result<Vec<Value>> {
        list(key)
            .into_iter()
            .map(|mut v| {
                // A null field is an absent one.
                if let Some(o) = v.as_object_mut() {
                    o.retain(|_, x| !x.is_null());
                }
                Ok(v)
            })
            .collect()
    };
    let mut state = State::default();
    for v in parse("notes")? {
        let note: NoteRecord = serde_json::from_value(v).context("a note")?;
        ensure!(
            PORTABLE_SOURCES.contains(&note.source.as_str()),
            "a note of unknown source {}",
            note.source
        );
        state.notes.push(note);
    }
    for mut v in parse("requests")? {
        let nonce = bare(v["nonce"].as_str().context("a request's nonce")?);
        ensure!(
            nonce.len() == 32 && hex::decode(&nonce).is_ok(),
            "a request's nonce is 16 bytes"
        );
        v["nonce"] = json!(nonce);
        state
            .requests
            .push(serde_json::from_value(v).context("a request")?);
    }
    for mut v in parse("sent")? {
        if let Some(memo) = v["memo"].as_str() {
            v["memo"] = json!(bare(memo));
        }
        state
            .sent
            .push(serde_json::from_value(v).context("a sent payment")?);
    }
    for mut v in parse("intents")? {
        if v["cancelled"] == "pending" {
            v["cancelled"] = json!(B256::ZERO);
        }
        state
            .intents
            .push(serde_json::from_value(v).context("an intent")?);
    }
    for v in parse("legs")? {
        state
            .legs
            .push(serde_json::from_value(v).context("an RFQ leg")?);
    }
    for v in parse("inFlight")? {
        ensure!(
            v["id"].is_string() && v["state"].is_string(),
            "an action in flight has an id and a state"
        );
        state.in_flight.push(v);
    }
    for v in parse("announced")? {
        ensure!(v["cm"].is_string(), "an announced payment has a commitment");
        state.announced.push(v);
    }
    state.memos_scanned = value["memosScanned"].as_u64().unwrap_or_default();
    Ok(state)
}

/// The account file of this wallet's pool (docs/protocol/ACCOUNT_STATE.md): the account document
/// with this pool's entry, sealed under the words' vault key `K("seal.root|vault")`. The web app
/// opens it with the same words.
pub fn export(
    vault_key: &[u8; 32],
    chain_id: u64,
    pool: Address,
    state: &State,
    exported_at: u64,
) -> Result<Vec<u8>> {
    let document = json!({
        "stack": STACK,
        "exportedAt": exported_at,
        "pools": [{
            "chainId": chain_id.to_string(),
            "pool": pool.to_string().to_lowercase(),
            "state": document_state(state)?,
        }],
    });
    let plain = Zeroizing::new(serde_json::to_vec(&document)?);
    seal(
        vault_key,
        ACCOUNT_AAD,
        json!({"format": ACCOUNT_FORMAT, "stack": STACK}),
        &plain,
    )
}

/// This pool's state in an account file the words open, the web app's or another CLI's; `None`
/// when the file holds nothing of this pool.
pub fn import(
    path: &Path,
    bytes: &[u8],
    vault_key: &[u8; 32],
    chain_id: u64,
    pool: Address,
) -> Result<Option<State>> {
    let file: Value = serde_json::from_slice(bytes)
        .with_context(|| format!("invalid account file {}", path.display()))?;
    ensure!(
        file["format"] == ACCOUNT_FORMAT
            && file["stack"] == STACK
            && file.as_object().is_some_and(|o| o.len() == 4),
        "not a SEAL account file"
    );
    let plain = open(vault_key, ACCOUNT_AAD, &file)
        .context("these words do not open this account file, or it was changed")?;
    let document: Value = serde_json::from_slice(&plain).context("a damaged account file")?;
    ensure!(document["stack"] == STACK, "a damaged account file");
    let pools = document["pools"]
        .as_array()
        .context("a damaged account file")?;
    let pool = pool.to_string().to_lowercase();
    let Some(entry) = pools.iter().find(|p| {
        p["chainId"].as_str() == Some(&chain_id.to_string()) && p["pool"] == pool.as_str()
    }) else {
        return Ok(None);
    };
    state_from_document(&entry["state"]).map(Some)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_wallet_round_trips_and_only_its_key_opens_it() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("w.json");
        let pool = Address::repeat_byte(1);
        let store = Store::open(&path, &[7; 32], 31337, pool)?;
        assert!(store.load()?.secret.is_none());
        let state = State {
            secret: Some(Secret::Words("x".into())),
            ..State::default()
        };
        store.save(&state)?;
        assert!(matches!(store.load()?.secret, Some(Secret::Words(w)) if w == "x"));
        drop(store);
        assert!(Store::open(&path, &[8; 32], 31337, pool)?.load().is_err());
        assert!(Store::open(&path, &[7; 32], 1, pool)?.load().is_err());
        Ok(())
    }

    #[test]
    fn unsupported_wallet_is_preserved() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("wallet");
        let bytes = br#"{"format":"unrecognized","stack":"hash-based"}"#;
        fs::write(&path, bytes)?;
        let store = Store::open(&path, &[7; 32], 31337, Address::ZERO)?;
        assert!(store.load().is_err());
        assert_eq!(fs::read(&path)?, bytes);
        Ok(())
    }

    const WORDS: &str = "abandon abandon abandon abandon abandon abandon abandon abandon abandon \
        abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon \
        abandon abandon abandon art";
    const CHAIN: u64 = 11155111;
    fn pool() -> Address {
        "0x00000000000000000000000000000000000000a1"
            .parse()
            .unwrap()
    }
    /// The account file the web app wrote with `WORDS` (apps/web/src/account-interop.test.ts).
    fn web_state() -> Result<State> {
        let vault = crate::words::vault_key(WORDS)?;
        let file = include_bytes!("../tests/fixtures/account-file-web.json");
        Ok(import(Path::new("web.json"), file, &vault, CHAIN, pool())?.expect("this pool"))
    }

    #[test]
    fn reads_the_web_apps_account_file() -> Result<()> {
        let state = web_state()?;
        assert_eq!(state.notes.len(), 3);
        assert_eq!(state.requests[0].nonce, "07".repeat(16));
        assert_eq!(state.requests[1].until, Some(1_800_000_000));
        assert_eq!(state.sent[0].memo.as_deref(), Some("0a0b0c"));
        assert_eq!(state.intents[0].expires_at, 1_700_003_600);
        assert!(state.intents[0].cancelled.is_none());
        assert_eq!(state.legs[0].receives, Some(B256::repeat_byte(0x52)));
        assert_eq!(state.in_flight.len(), 2);
        assert_eq!(state.announced.len(), 1);
        assert_eq!(state.memos_scanned, 42);
        // The words of another account don't open it; another pool finds nothing in it.
        let file = include_bytes!("../tests/fixtures/account-file-web.json");
        assert!(import(Path::new("w"), file, &[9; 32], CHAIN, pool()).is_err());
        let vault = crate::words::vault_key(WORDS)?;
        assert!(import(Path::new("w"), file, &vault, 1, pool())?.is_none());
        Ok(())
    }

    #[test]
    fn writes_the_file_the_web_app_reads() -> Result<()> {
        let state = web_state()?;
        let vault = crate::words::vault_key(WORDS)?;
        let bytes = export(&vault, CHAIN, pool(), &state, 1_700_000_000_000)?;
        let file: Value = serde_json::from_slice(&bytes)?;
        let keys: Vec<&String> = file.as_object().unwrap().keys().collect();
        assert_eq!(keys, ["ciphertext", "format", "nonce", "stack"]);
        assert_eq!(file["format"], "seal-account");
        // Read back, it is what it was; the web app reads it in account-interop.test.ts.
        let again = import(Path::new("cli.json"), &bytes, &vault, CHAIN, pool())?.unwrap();
        assert_eq!(document_state(&again)?, document_state(&state)?);
        let fixture =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/account-file-cli.json");
        if std::env::var_os("WRITE_ACCOUNT_FIXTURES").is_some() {
            fs::write(&fixture, &bytes)?;
        }
        let committed = import(&fixture, &fs::read(&fixture)?, &vault, CHAIN, pool())?.unwrap();
        assert_eq!(document_state(&committed)?, document_state(&state)?);
        Ok(())
    }

    #[test]
    fn a_copy_merged_again_changes_nothing() -> Result<()> {
        let web = web_state()?;
        let mut mine = State::default();
        mine.requests.push(Request {
            nonce: "11".repeat(16),
            pre: B256::repeat_byte(0x21),
            purpose: "direct".into(),
            position: None,
            until: None,
        });
        mine.intents = web.intents.clone();
        mine.intents[0].cancelled = Some(B256::ZERO);
        mine.merge(web.clone());
        let once = document_state(&mine)?;
        mine.merge(web.clone());
        assert_eq!(document_state(&mine)?, once);
        assert_eq!(mine.requests.len(), 3);
        // A cancellation on its way stays one, and goes to the file as "pending".
        assert_eq!(once["intents"][0]["cancelled"], "pending");
        assert_eq!(mine.memos_scanned, 0);
        Ok(())
    }

    /// The state main's CLI saves, with a payment and no `sending` or `depositing`: it loads, and
    /// with nothing on its way it is saved again as main wrote it, so main reads it too.
    #[test]
    fn a_wallet_state_main_wrote_loads() -> Result<()> {
        let main = json!({
            "secret": {"words": "x"},
            "cursor": {"block": 7, "hash": B256::repeat_byte(3)},
            "logs": [], "notes": [], "requests": [],
            "sent": [{"kind": "direct", "position": B256::ZERO, "shares": "5",
                "cm": B256::repeat_byte(1), "tx": B256::repeat_byte(2)}],
            "intents": [], "legs": [], "inFlight": [], "announced": [], "memosScanned": 3,
        });
        let state: State = serde_json::from_value(main.clone())?;
        assert!(state.sending.is_empty() && state.depositing.is_empty());
        assert_eq!(serde_json::to_value(&state)?, main);
        Ok(())
    }

    #[test]
    fn a_deposit_goes_a_day_after_another_transaction_used_its_nonce() {
        let sender = Address::repeat_byte(5);
        let mut deposit = Depositing {
            position: B256::ZERO,
            blind: [1; 7],
            tx: B256::repeat_byte(9),
            sender: Some(sender),
            nonce: Some(4),
            used: None,
        };
        let (free, taken) = (BTreeMap::from([(sender, 4)]), BTreeMap::from([(sender, 5)]));
        // Its nonce free, or its count unread, it may still land.
        assert!(!deposit.superseded(&free, 1_000));
        assert!(!deposit.superseded(&BTreeMap::new(), 1_000));
        assert_eq!(deposit.used, None);
        // Used: kept for a day, past any reorganisation, then gone.
        assert!(!deposit.superseded(&taken, 2_000));
        assert_eq!(deposit.used, Some(2_000));
        assert!(!deposit.superseded(&BTreeMap::new(), 2_000 + SENT_GRACE_SECONDS + 1));
        assert!(!deposit.superseded(&taken, 2_000 + SENT_GRACE_SECONDS));
        assert!(deposit.superseded(&taken, 2_000 + SENT_GRACE_SECONDS + 1));
        // A reorganisation that frees the nonce starts the day again.
        assert!(!deposit.superseded(&free, 3_000));
        assert_eq!(deposit.used, None);
        assert!(!deposit.superseded(&taken, 2_000 + SENT_GRACE_SECONDS + 1));
        // One saved without its nonce, as before this field, waits for its log.
        let mut unknown = Depositing {
            nonce: None,
            used: None,
            ..deposit
        };
        assert!(!unknown.superseded(&taken, u64::MAX));
    }

    #[test]
    fn unsupported_account_formats_are_refused() -> Result<()> {
        let vault = crate::words::vault_key(WORDS)?;
        for bytes in [
            &br#"{"format":"unknown","stack":"hash-based"}"#[..],
            &br#"{"format":"seal-account","stack":"unknown"}"#[..],
            &br#"{"format":"seal-account"}"#[..],
        ] {
            assert!(import(Path::new("account"), bytes, &vault, CHAIN, pool()).is_err());
        }
        // The web app's device vault is no account file.
        let device =
            br#"{"format":"seal-account-vault","stack":"hash-based","iv":"","ciphertext":""}"#;
        assert!(import(Path::new("d"), device, &vault, CHAIN, pool()).is_err());
        Ok(())
    }
}
