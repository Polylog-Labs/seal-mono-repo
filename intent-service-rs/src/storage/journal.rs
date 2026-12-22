//! The executor's AES-GCM journal. Never reset a wallet's nonce or signed bytes.

mod delta;
pub(crate) mod earnings;
mod log;

use super::super::{config::Config, crypto};
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File, OpenOptions},
    io::{BufRead, BufReader, ErrorKind, Write},
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
};
use zeroize::Zeroizing;

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress: Option<super::progress::Progress>,
    pub digest: String,
    pub state: String,
    pub deadline: u64,
    pub nullifiers: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signed: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub remote: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<u64>,
    /// The quoted operation, such as `deposit`. Kept after completion so logs can name it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation: Option<String>,
    /// The consolidation a confirmed payment paid for (`Engine::follow_ups`): its calldata, its
    /// memo, and how far it got (`waiting`, `broadcast`, `confirmed`, `failed`, `unconfirmed`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub follow_up: Option<Value>,
}
impl Record {
    /// The operation a request was quoted for.
    pub fn operation_of(request: &Value) -> Option<String> {
        request["quote"]["operation"].as_str().map(str::to_owned)
    }
    /// Rejected signed transactions may have reached the network before rejection.
    pub fn needs_recovery(&self) -> bool {
        self.completed_at.is_none() || self.signed.is_some()
    }

    pub fn pending_follow_up(&self) -> bool {
        self.follow_up
            .as_ref()
            .is_some_and(|f| matches!(f["state"].as_str(), Some("waiting" | "broadcast")))
    }
    fn keep_for_recovery(&self) -> bool {
        self.needs_recovery() || self.pending_follow_up()
    }
}
/// An executor transaction outside the intent records (`Engine::sponsor`): what it was charged
/// against the day's budget at its signing cap, until its receipt says what it cost.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Charge {
    /// The UTC day (`time / 86400`) whose budget it was charged to.
    pub day: u64,
    /// What it holds of that budget, in wei: its cost at the signing cap until it is mined, then
    /// what its receipt says it cost.
    pub wei: String,
    pub sent_at: u64,
    /// A `commitRoot` no fee has paid for yet: it counts toward `rootCommitBudgetWei` for its day.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub root_commit: bool,
    /// Its receipt was read. An incomplete price leaves the reservation in place.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub mined: bool,
    /// The intent record a root commit was sent ahead of.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub intent: Option<String>,
}

/// A sponsored RFQ waiting for inclusion, already charged against the executor budget.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub struct RfqBundle {
    /// The signed settlement includes the nonce and both legs' deadline.
    pub raw: String,
    /// A restart can safely repeat the same bytes. No journal write for every new block.
    #[serde(skip)]
    pub attempted_block: Option<u64>,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Data {
    pub version: u32,
    pub identity: String,
    pub next_nonce: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nonce_repair: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rfq_bundle: Option<RfqBundle>,
    pub budgets: BTreeMap<String, String>,
    pub records: BTreeMap<String, Record>,
    pub fee_notes: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) earnings: Option<earnings::Earnings>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub(crate) credited: BTreeMap<String, bool>,
    /// The batch route's transaction in flight (`runtime::direct::BatchCall`): its signed bytes,
    /// nonce, hash, cost and every earlier fee of the same nonce, saved before it is broadcast.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub batch: Option<Value>,
    /// Sponsored transactions by hash, until their receipts reconcile `budgets`; root commits stay
    /// until their day ends.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub charges: BTreeMap<String, Charge>,
}
impl Data {
    /// These operations have their own completion paths on the original deployment.
    /// A direct transaction receipt cannot establish that they finished.
    pub fn needs_original_deployment(&self) -> bool {
        self.batch.is_some()
            || self.earnings.as_ref().is_some_and(|e| e.pending.is_some())
            || self.rfq_bundle.is_some()
            || self.nonce_repair.is_some()
            || self.records.values().any(Record::pending_follow_up)
    }

    /// Signed bytes remain recoverable until reconciled, even if the status is terminal.
    pub fn has_admission_capacity(&self) -> bool {
        self.records
            .values()
            .filter(|r| r.completed_at.is_none())
            .take(1000)
            .count()
            < 1000
    }

    /// Keep live quote IDs for replay checks, every recoverable record, and recent
    /// terminal status history for clients that return after their quote expires.
    fn prune_history(&mut self, time: u64) {
        const HISTORY: usize = 1000;
        self.records.retain(|_, record| {
            record.keep_for_recovery()
                || record.deadline >= time
                || record
                    .completed_at
                    .is_some_and(|at| time.saturating_sub(at) <= 86_400)
        });
        if self.records.len() <= HISTORY {
            return;
        }
        let mut terminal: Vec<_> = self
            .records
            .iter()
            .filter(|(_, record)| !record.keep_for_recovery() && record.deadline < time)
            .map(|(id, record)| (record.completed_at, id.clone()))
            .collect();
        if terminal.len() > HISTORY {
            terminal.sort_unstable();
            for (_, id) in &terminal[..terminal.len() - HISTORY] {
                self.records.remove(id);
            }
        }
    }
}
/// Incremental saves compare against the last committed data. Keep that
/// baseline read-only, including for callers that hold a mutable Journal.
pub struct Snapshot {
    pub data: Data,
}

pub struct Journal {
    snapshot: Snapshot,
    path: PathBuf,
    key: Zeroizing<[u8; 32]>,
    poisoned: bool,
    log: Option<log::Log>,
}

impl std::ops::Deref for Journal {
    type Target = Snapshot;

    fn deref(&self) -> &Snapshot {
        &self.snapshot
    }
}

pub fn private_write(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    File::open(path.parent().unwrap())?.sync_all()?;
    Ok(())
}
/// The fee-note ledger beside a journal: one JSON line per confirmed fee note, its payload the
/// note's ledger row (`FeeKey::ledger_row`). Append-only and private (0600): `export-fees` turns
/// it into the file `seal --raw-keys payment import --role fee` reads.
pub fn fee_ledger(journal: &Path) -> PathBuf {
    journal.with_file_name("fee-notes.jsonl")
}

/// The ledger's lines, skipping any a crash left incomplete.
pub fn ledger_entries(path: &Path) -> Result<Vec<Value>> {
    let file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.into()),
    };
    let mut entries = Vec::new();
    for line in BufReader::new(file).lines() {
        if let Ok(entry) = serde_json::from_str::<Value>(&line?) {
            entries.push(entry);
        }
    }
    Ok(entries)
}

/// The ledger's rows of this chain and pool. A row without its fields is an error that names it.
pub fn ledger_notes(config: &Config, journal: &Path) -> Result<Vec<(String, String)>> {
    let mut notes = Vec::new();
    for (index, entry) in ledger_entries(&fee_ledger(journal))?.iter().enumerate() {
        let (Some(chain), Some(pool), Some(commitment), Some(payload)) = (
            entry["chainId"].as_u64(),
            entry["pool"]
                .as_str()
                .and_then(|pool| pool.parse::<alloy::primitives::Address>().ok()),
            entry["commitment"].as_str(),
            entry["payload"].as_str(),
        ) else {
            anyhow::bail!("fee-notes.jsonl entry {}: is not a fee note", index + 1);
        };
        if chain == config.chain_id && pool == config.pool {
            notes.push((commitment.to_owned(), payload.to_owned()));
        }
    }
    Ok(notes)
}

pub fn ledger_commitments(path: &Path) -> Result<BTreeSet<String>> {
    Ok(ledger_entries(path)?
        .iter()
        .filter_map(|entry| entry["commitment"].as_str().map(str::to_owned))
        .collect())
}

pub fn append_ledger(
    path: &Path,
    chain_id: u64,
    pool: alloy::primitives::Address,
    notes: &[(&String, &String)],
) -> Result<()> {
    let mut text = String::new();
    for (commitment, payload) in notes {
        text.push_str(&serde_json::to_string(&serde_json::json!({
            "chainId": chain_id, "pool": pool, "commitment": commitment, "payload": payload,
        }))?);
        text.push('\n');
    }
    let mut file = OpenOptions::new()
        .append(true)
        .create(true)
        .mode(0o600)
        .open(path)?;
    // A line torn by a crash is skipped on read; start the next on a line of its own.
    if file.metadata()?.len() > 0 && !fs::read(path)?.ends_with(b"\n") {
        file.write_all(b"\n")?;
    }
    file.write_all(text.as_bytes())?;
    file.sync_all()?;
    Ok(())
}

pub fn private_dir(path: &Path) -> Result<()> {
    fs::create_dir_all(path)?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    Ok(())
}
pub fn id(capability: &str) -> Result<String> {
    ensure!(
        capability.len() == 64
            && capability
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
        "Invalid intent ID"
    );
    Ok(hex::encode(Sha256::digest(format!(
        "seal.relay-intent-id:{capability}"
    ))))
}
impl Journal {
    pub fn load(path: PathBuf, key: [u8; 32], identity: String) -> Result<Self> {
        if let Some(journal) = Self::open(path.clone(), key, &identity)? {
            return Ok(journal);
        }
        let mut journal = Self {
            snapshot: Snapshot {
                data: Data {
                    version: 1,
                    identity,
                    next_nonce: 0,
                    nonce_repair: None,
                    rfq_bundle: None,
                    budgets: BTreeMap::new(),
                    records: BTreeMap::new(),
                    fee_notes: BTreeMap::new(),
                    earnings: None,
                    credited: BTreeMap::new(),
                    batch: None,
                    charges: BTreeMap::new(),
                },
            },
            path,
            key: Zeroizing::new(key),
            poisoned: false,
            log: None,
        };
        journal.commit(journal.data.clone())?;
        Ok(journal)
    }
    /// Read without creating or modifying recovery storage, including on an
    /// identity/authentication failure during an interrupted deployment switch.
    pub fn open(path: PathBuf, key: [u8; 32], identity: &str) -> Result<Option<Self>> {
        let Some((mut data, mut log)) = log::open(&path, &key, identity)? else {
            return Ok(None);
        };
        ensure!(
            data.version == 1 && data.identity == identity,
            "Journal identity mismatch"
        );
        let saved = data.records.len();
        data.prune_history(crate::transport::rpc::now());
        // A read may prune terminal records. Make those removals durable on
        // the first commit even if no other record has changed.
        if saved != data.records.len() {
            log.require_checkpoint();
        }
        Ok(Some(Self {
            snapshot: Snapshot { data },
            path,
            key: Zeroizing::new(key),
            poisoned: false,
            log: Some(log),
        }))
    }
    /// Archive the exact encrypted bytes before atomically changing deployment.
    /// Wallet nonce and spending reservations must never be reset.
    pub fn change_deployment(&mut self, mut next: Data, identity: String) -> Result<()> {
        ensure!(
            !self.data.needs_original_deployment() && !next.needs_original_deployment(),
            "Unfinished work on the original deployment"
        );
        ensure!(
            next.records.values().all(|r| !r.needs_recovery()),
            "Unresolved journal records"
        );
        ensure!(
            next.next_nonce >= self.data.next_nonce && next.budgets == self.data.budgets,
            "Wallet accounting must be preserved"
        );
        ensure!(identity != self.data.identity, "Unchanged deployment");
        next.identity = identity;
        next.earnings = None;
        next.credited.clear();
        next.fee_notes.clear(); // Notes belong to the archived pool, not the new one.
        self.store(next)
    }
    /// Attempt height is local to this process. A restart may safely
    /// resubmit the exact same signed bytes.
    pub fn mark_rfq_attempt(&mut self, block: u64) -> Result<&str> {
        let bundle = self
            .snapshot
            .data
            .rfq_bundle
            .as_mut()
            .ok_or_else(|| anyhow::anyhow!("Missing RFQ bundle"))?;
        bundle.attempted_block = Some(block);
        Ok(&bundle.raw)
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
    pub fn commit(&mut self, data: Data) -> Result<()> {
        ensure!(
            data.identity == self.data.identity,
            "Journal identity mismatch"
        );
        self.store(data)
    }

    fn store(&mut self, mut data: Data) -> Result<()> {
        ensure!(!self.poisoned, "Local recovery storage needs attention");
        data.prune_history(crate::transport::rpc::now());
        for record in data.records.values_mut() {
            let stage = super::progress::stage(&record.state, record.reason.as_deref());
            let p = record.progress.get_or_insert_with(Default::default);
            // A canonical receipt can still be waiting for the configured finality.
            let stage = if stage == "broadcast" && p.stage == "confirming" {
                "confirming"
            } else {
                stage
            };
            p.advance(stage, record.reason.as_deref(), None);
        }
        let result = (|| {
            ensure!(data.version == 1, "Unsupported journal data");
            private_dir(
                self.path
                    .parent()
                    .ok_or_else(|| anyhow::anyhow!("Invalid journal path"))?,
            )?;
            log::commit(&self.path, &self.key, self.log.as_ref(), &self.data, &data)
        })();
        if result.is_err() {
            self.poisoned = true;
        }
        self.log = Some(result?);
        self.snapshot.data = data;
        Ok(())
    }
}
pub fn status(record: Option<&Record>) -> Value {
    let Some(record) = record else {
        return serde_json::json!({"state":"unknown"});
    };
    // Keep the original transport state for existing clients; expose execution
    // progress separately so broadcast cannot be mistaken for confirmation.
    let mut value = serde_json::json!({
        "state": match record.state.as_str() { "deferred" => "queued", "confirmed" => "broadcast", state => state },
        "executionState": record.state,
        "progress": record.progress,
    });
    if let Some(hash) = &record.hash {
        value["transactionHash"] = hash.clone().into();
    }
    if let Some(reason) = &record.reason {
        value["reason"] = reason.clone().into();
    }
    if record.state == "rejected" {
        value["error"] = record.reason.clone().into();
    }
    if let Some(follow) = &record.follow_up {
        value["followUp"] = serde_json::json!({"kind":"consolidate","state":follow["state"]});
        if follow["transactionHash"].is_string() {
            value["followUp"]["transactionHash"] = follow["transactionHash"].clone();
        }
    }
    value
}

#[cfg(test)]
mod tests {
    use super::super::super::crypto;
    use super::*;
    use openssl::symm::{Cipher, encrypt_aead};
    use std::env;

    #[test]
    fn the_fee_ledger_appends_each_note_once_and_survives_a_torn_line() {
        let root =
            env::temp_dir().join(format!("seal-ledger-{}", hex::encode(crypto::random_key())));
        private_dir(&root).unwrap();
        let ledger = fee_ledger(&root.join("journal.bin"));
        assert_eq!(ledger, root.join("fee-notes.jsonl"));
        assert!(ledger_commitments(&ledger).unwrap().is_empty());
        let pool = alloy::primitives::Address::with_last_byte(5);
        let (a, b) = ("aa".to_owned(), "0x01".to_owned());
        append_ledger(&ledger, 1, pool, &[(&a, &b)]).unwrap();
        assert_eq!(
            fs::metadata(&ledger).unwrap().permissions().mode() & 0o777,
            0o600
        );
        let mut torn = fs::read(&ledger).unwrap();
        torn.extend_from_slice(b"{\"commitment\":\"cc");
        fs::write(&ledger, torn).unwrap();
        let c = "bb".to_owned();
        append_ledger(&ledger, 1, pool, &[(&c, &b)]).unwrap();
        let entries = ledger_entries(&ledger).unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0]["chainId"], 1);
        assert_eq!(entries[1]["payload"], "0x01");
        assert_eq!(
            ledger_commitments(&ledger).unwrap(),
            BTreeSet::from(["aa".to_owned(), "bb".to_owned()])
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn startup_and_commits_preserve_live_work_when_terminal_history_is_large() {
        let root = env::temp_dir().join(format!(
            "seal-history-{}",
            hex::encode(crypto::random_key())
        ));
        let path = root.join("journal.bin");
        let mut journal = Journal::load(path.clone(), [9; 32], "deployment".into()).unwrap();
        let mut data = journal.data.clone();
        let now = crate::transport::rpc::now();
        let terminal: Record = serde_json::from_value(serde_json::json!({
            "digest":"d", "state":"confirmed", "deadline": now-1, "nullifiers":[], "remote":false,
            "completedAt":now-1
        }))
        .unwrap();
        for number in 0..10001 {
            data.records.insert(number.to_string(), terminal.clone());
        }
        assert!(data.has_admission_capacity());
        let mut signed = terminal.clone();
        signed.signed = Some(serde_json::json!({"raw":"saved bytes"}));
        data.records.insert("signed".into(), signed);
        let mut active = terminal.clone();
        active.completed_at = None;
        data.records.insert("active".into(), active);
        let mut follow = terminal.clone();
        follow.follow_up = Some(serde_json::json!({"state":"waiting"}));
        data.records.insert("follow".into(), follow);
        let mut live_quote = terminal;
        live_quote.deadline = now + 600;
        data.records.insert("valid".into(), live_quote);
        data.next_nonce = 17;
        // A legacy encrypted snapshot can contain more terminal rows than current commits keep.
        let mut tag = [0; 16];
        let iv = [3; 12];
        let enc = encrypt_aead(
            Cipher::aes_256_gcm(),
            &[9; 32],
            Some(&iv),
            b"deployment",
            &serde_json::to_vec(&data).unwrap(),
            &mut tag,
        )
        .unwrap();
        fs::write(&path, [&iv[..], &tag, &enc].concat()).unwrap();
        journal = Journal::load(path.clone(), [9; 32], "deployment".into()).unwrap();
        assert_eq!(journal.data.records.len(), 1004);
        journal.commit(journal.data.clone()).unwrap();
        let reopened = Journal::open(path, [9; 32], "deployment").unwrap().unwrap();
        for id in ["signed", "active", "follow", "valid"] {
            assert!(reopened.data.records.contains_key(id));
        }
        assert_eq!(reopened.data.next_nonce, 17);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn direct_journal_roundtrip_wrong_key_identity_tamper_and_poison() {
        let root = env::temp_dir().join(format!(
            "seal-journal-{}",
            hex::encode(crypto::random_key())
        ));
        private_dir(&root).unwrap();
        let path = root.join("journal.bin");
        let mut journal = Journal::load(path.clone(), [7; 32], "wallet:chain:pool".into()).unwrap();
        let mut data = journal.data.clone();
        data.next_nonce = 42;
        data.fee_notes
            .insert("commitment".into(), "private-fee-opening".into());
        journal.commit(data).unwrap();
        let bytes = fs::read(&path).unwrap();
        assert!(!bytes.windows(7).any(|s| s == b"private"));
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(
            Journal::load(path.clone(), [7; 32], "wallet:chain:pool".into())
                .unwrap()
                .data
                .next_nonce,
            42
        );
        assert!(Journal::load(path.clone(), [8; 32], "wallet:chain:pool".into()).is_err());
        assert!(Journal::load(path.clone(), [7; 32], "other-wallet".into()).is_err());
        let mut corrupt = bytes.clone();
        corrupt[29] ^= 1;
        fs::write(&path, corrupt).unwrap();
        assert!(Journal::load(path.clone(), [7; 32], "wallet:chain:pool".into()).is_err());
        fs::write(&path, bytes).unwrap();
        fs::remove_file(&path).unwrap();
        fs::create_dir(&path).unwrap();
        assert!(journal.commit(journal.data.clone()).is_err());
        fs::remove_dir(&path).unwrap();
        assert!(
            journal.commit(journal.data.clone()).is_err(),
            "Failed storage must remain poisoned"
        );
        fs::remove_dir_all(root).unwrap();
    }
}
