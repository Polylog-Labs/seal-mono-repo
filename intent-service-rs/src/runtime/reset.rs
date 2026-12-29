//! `reset`: drops the account and note data managed under the service keys and replaces the keys that data
//! was sealed under, keeping the executor, its nonce and spending, and the operator's settings.
//!
//! The order is what makes an interrupted reset safe. A marker beside the journal is written
//! before anything changes and removed last; while it exists the service does not start, and
//! another `reset --execute` finishes the work into the same backup directory. Every step can be
//! repeated. The database transaction that drops the data runs before the marker, so a database
//! that refuses leaves everything as it was, and commits after everything that is backed up.

use super::{
    postgres, restart,
    standalone::{self, StartupFailure},
};
use crate::{
    config::Config,
    crypto,
    storage::{
        db,
        journal::{self, Journal, private_dir},
    },
    transport::rpc::{Rpc, number},
};
use alloy::primitives::{Address, U256};
use anyhow::{Context, Result, ensure};
use deadpool_postgres::Pool;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    env, fs, io,
    net::SocketAddr,
    os::unix::fs::{MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    time::Duration,
};
use zeroize::Zeroizing;

/// Schemas that hold account, note, request or delivery data. They are dropped whole, and the next
/// start creates them with this release's migrations. `seal_relayer` is the queue of the split
/// service earlier releases had, and `seal_rfq` the maker directory: no start creates
/// either again.
const DROPPED: [&str; 9] = [
    "seal_batch",
    "seal_book",
    "seal_deferred",
    "seal_delivery",
    "seal_deposit_addresses",
    "seal_dispenser",
    "seal_lanes",
    "seal_relayer",
    "seal_rfq",
];
/// `seal_rescue` (`migrations/015_rescue_ledger.sql`) holds spending records, no account data.
#[cfg(test)]
const KEPT: [&str; 2] = ["seal_rescue", "seal_backup"];

/// Directories beside the journal whose files are moved to the backup, and the name inside each
/// that stays: proof profiles are public and large.
const WALLETS: [(&str, Option<&str>); 2] =
    [("maker", Some("proof-profiles")), ("fee-account", None)];
const MARKER: &str = "reset.pending";

/// Keys of a private environment that no part of this release reads: the X25519 secrets that the
/// X-Wing seeds replaced, and the unused fee viewing seed. A reset removes them from the environment, and only the backup's copy of
/// it keeps them. Every other key stays: a maker of the operator's own reads keys under names its
/// configuration chooses, so a key this service does not know may still be read.
const SUPERSEDED: [&str; 4] = [
    "SEAL_SUBMISSION_PRIVATE_KEY",
    "SEAL_FEE_VIEWING_PRIVATE_KEY",
    "SEAL_FEE_VIEWING_SEED",
    "SEAL_MAKER_X25519_KEY",
];

/// Whether a reset of the service whose journal is at `journal` has not finished.
pub fn pending(journal: &Path) -> bool {
    journal.with_file_name(MARKER).exists()
}

#[derive(Default)]
pub struct Options {
    pub execute: bool,
    pub mainnet: bool,
    /// The pool address given as confirmation. Asked for when absent.
    pub pool: Option<String>,
}

/// New keys and their public forms.
struct Keys {
    env: [(&'static str, Zeroizing<String>); 2],
    public: [(&'static str, String); 1],
}

impl Keys {
    fn new() -> Result<Self> {
        let submission = Zeroizing::new(crypto::random_key());
        let spend = Zeroizing::new(crate::domain::stark::FeeKey::random_text());
        Ok(Self {
            public: [(
                "submissionKey",
                crypto::SubmissionKeys::new(&submission).public().prefixed(),
            )],
            env: [
                (
                    "SEAL_SUBMISSION_SEED",
                    Zeroizing::new(hex::encode(*submission)),
                ),
                ("SEAL_FEE_SPEND_KEY", spend),
            ],
        })
    }
}

/// One service's state, and what `reset` writes into it.
struct Instance {
    env_source: PathBuf,
    env_file: PathBuf,
    config_file: PathBuf,
    /// The saved configuration with the new public keys.
    edited: Value,
    /// The saved identity, and the one `make run` selects. They differ when the next start moves
    /// this executor to another pool.
    saved: Config,
    selected: Config,
    journal: PathBuf,
    journal_key: [u8; 32],
    databases: Vec<(&'static str, Pool)>,
    keys: Keys,
}

impl Instance {
    /// The instance the private environment names. The public keys of the saved configuration are
    /// what this command writes, so they are replaced before the rest is checked.
    fn load(root: &Path, env_file: &Path) -> Result<Self> {
        let variable = |name: &str| {
            env::var(name)
                .ok()
                .filter(|value| !value.is_empty())
                .context(StartupFailure(
                    "reset needs the private environment of a make run service: SEAL_RELAYER_CONFIG, SEAL_JOURNAL_PATH and SEAL_JOURNAL_KEY.",
                ))
        };
        let config_file = PathBuf::from(variable("SEAL_RELAYER_CONFIG")?);
        let journal = PathBuf::from(variable("SEAL_JOURNAL_PATH")?);
        let journal_key = crypto::fixed(&variable("SEAL_JOURNAL_KEY")?)?;
        let keys = Keys::new()?;
        let edited = with_public_keys(Config::read_file()?, &keys)?;
        let (saved, selected) = standalone::select_saved(root, Config::resolve(edited.clone())?)?;
        Ok(Self {
            env_source: env_file.to_path_buf(),
            env_file: standalone::managed_path(env_file)?,
            config_file,
            edited,
            saved,
            selected,
            journal,
            journal_key,
            databases: databases(|name| env::var(name).ok().filter(|url| !url.is_empty()))?,
            keys,
        })
    }

    fn state(&self) -> Result<&Path> {
        self.journal.parent().context("Invalid journal path")
    }

    fn open_journal(&self) -> Result<Option<Journal>> {
        let open = |config| {
            Journal::open(
                self.journal.clone(),
                self.journal_key,
                &restart::identity(config),
            )
        };
        match open(&self.saved) {
            Err(_) if self.saved.pool != self.selected.pool => open(&self.selected),
            result => result,
        }
        .context(StartupFailure(
            "Cannot read the recovery journal, so its signed transactions are unknown. This run dropped and replaced nothing. Check SEAL_JOURNAL_KEY and that the journal belongs to this configuration.",
        ))
    }

    /// Files beside the journal whose names start with the journal's and end as given: journals of
    /// earlier pools, and temporary files an interrupted write left.
    fn beside_journal(&self, matches: impl Fn(&str) -> bool) -> Result<Vec<PathBuf>> {
        let mut found = Vec::new();
        for entry in entries(self.state()?)? {
            if entry
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(&matches)
            {
                found.push(entry);
            }
        }
        Ok(found)
    }

    fn archives(&self) -> Result<Vec<PathBuf>> {
        let stem = self
            .journal
            .file_stem()
            .context("Invalid journal path")?
            .to_string_lossy()
            .into_owned();
        self.beside_journal(|name| {
            name.ends_with(".bak")
                && ["deployment-", "unresumed-"]
                    .iter()
                    .any(|kind| name.starts_with(&format!("{stem}.{kind}")))
        })
    }

    /// What would be dropped, as lines for the operator. No line holds a secret.
    async fn report(
        &self,
        journal: Option<&Journal>,
        databases: &[Database],
    ) -> Result<Vec<String>> {
        let mut lines = vec![format!(
            "Executor {} on chain {}, pool {}.",
            self.saved.executor, self.saved.chain_id, self.saved.pool
        )];
        for Database { name, client, .. } in databases {
            let tables = census(client).await?;
            if tables.is_empty() {
                lines.push(format!("{name}: no service data."));
            }
            for (table, rows) in tables {
                lines.push(format!("{name}: {table}, {rows} rows."));
            }
        }
        let mut notes = BTreeMap::new();
        let (mut requests, mut journal_notes) = (0, 0);
        if let Some(journal) = journal {
            requests = journal.data.records.len();
            journal_notes = journal.data.fee_notes.len();
            notes.extend(journal.data.fee_notes.clone());
        }
        lines.push(format!(
            "Journal: {requests} requests, {journal_notes} fee notes."
        ));
        let ledger = journal::ledger_entries(&journal::fee_ledger(&self.journal))?;
        lines.push(format!("Fee ledger: {} fee notes.", ledger.len()));
        for entry in &ledger {
            if let (Some(commitment), Some(payload)) =
                (entry["commitment"].as_str(), entry["payload"].as_str())
            {
                notes.insert(commitment.to_owned(), payload.to_owned());
            }
        }
        lines.extend(self.fee_values(&notes));
        lines.push(format!(
            "Journals of earlier pools: {} (moved to the backup).",
            self.archives()?.len()
        ));
        for (name, stays) in WALLETS {
            let files = entries(&self.state()?.join(name))?
                .iter()
                .filter(|path| stays.is_none_or(|stays| !path.ends_with(stays)))
                .count();
            let held = match (name, files) {
                (_, 0) => String::new(),
                ("maker", _) => self.maker_inventory().await,
                _ => " Unclaimed fees it holds stay readable only from the backup.".into(),
            };
            lines.push(format!(
                "{}: {files} files (moved to the backup).{held}",
                if name == "maker" {
                    "Hosted maker's keys, words, wallet and state"
                } else {
                    "Fee account's wallet"
                }
            ));
        }
        if env::var_os("SEAL_MAKER_CONFIG").is_some() {
            lines.push("Kept: the maker of your own that SEAL_MAKER_CONFIG names. Its keys, wallet and state are not the service's.".into());
        }
        lines.push(
            "Replaced: SEAL_SUBMISSION_SEED and SEAL_FEE_SPEND_KEY, with the submission public key in the saved configuration.".into(),
        );
        let present = standalone::private_env(&self.env_file)?;
        let superseded: Vec<&str> = SUPERSEDED
            .into_iter()
            .filter(|key| present.contains_key(*key))
            .collect();
        if !superseded.is_empty() {
            lines.push(format!(
                "Removed from the private environment: {}, which this version does not read. The backup's copy of the environment keeps them.",
                superseded.join(", ")
            ));
        }
        lines.push(
            "Kept: the executor, its nonce and daily spending, rescue budgets, encrypted account backups, storage limits, settings, database, deployment selection and certificates.".into(),
        );
        lines.push(
            "Dropped for good: the database rows, with any fee notes the split queue of an earlier release kept there. The journal and fee ledger are cleared, and copied to the backup first, still encrypted. Unclaimed fees in them can then be recovered only by hand. To keep them, claim them or save them with export-fees PRIVATE_OUTPUT first, with the version that recorded them: this version reads only the hash-based pool's fee notes, recorded under SEAL_FEE_SPEND_KEY, and export-fees stops at the first it cannot read, so export any incompatible notes with the release that recorded them before updating.".into(),
        );
        Ok(lines)
    }

    /// The fee notes the present keys open, by position. Whether one was claimed is not read.
    fn fee_values(&self, notes: &BTreeMap<String, String>) -> Vec<String> {
        if notes.is_empty() {
            return Vec::new();
        }
        let Ok(key) = crate::domain::stark::FeeKey::load() else {
            return vec![format!(
                "Fee notes: {} in all; their values cannot be read without the present fee key.",
                notes.len()
            )];
        };
        let mut held = BTreeMap::<Address, (U256, u64)>::new();
        for (commitment, payload) in notes {
            let Ok(row) = serde_json::from_str::<Value>(payload) else {
                continue;
            };
            let opens = key
                .row_commitment(&row)
                .is_ok_and(|c| crypto::fixed::<32>(commitment).ok() == Some(c.0));
            let (Some(position), Some(shares)) = (
                row["position"]
                    .as_str()
                    .and_then(|p| p.parse::<alloy::primitives::B256>().ok()),
                row["shares"].as_str().and_then(|s| s.parse::<U256>().ok()),
            ) else {
                continue;
            };
            if opens {
                let token = Address::from_word(position);
                let held = held.entry(token).or_default();
                held.0 = held.0.saturating_add(shares);
                held.1 += 1;
            }
        }
        let opened: u64 = held.values().map(|(_, count)| count).sum();
        let mut lines = vec![format!(
            "Fee notes: {} in all, {opened} readable. Some may be claimed already.",
            notes.len()
        )];
        for (position, (value, count)) in held {
            let asset = self.saved.assets.get(&position);
            lines.push(format!(
                "Fee notes in {} ({position}): {value} pool shares in {count} notes.",
                asset
                    .and_then(|asset| asset.symbol.as_deref())
                    .unwrap_or("another position"),
            ));
        }
        lines
    }

    /// The hosted maker's public address and what the running service last reported it holds.
    async fn maker_inventory(&self) -> String {
        let address = fs::read_to_string(self.journal.with_file_name("maker/account.key"))
            .ok()
            .and_then(|key| {
                key.trim()
                    .parse::<alloy::signers::local::Secp256k1Signer>()
                    .ok()
            })
            .map_or_else(String::new, |signer| {
                format!(" Its address is {}.", signer.address())
            });
        let inventory = async {
            let health: Value = reqwest::Client::builder()
                .timeout(Duration::from_secs(3))
                .no_proxy()
                .build()?
                .get(format!("http://{}/relay/health", bind()?))
                // The service takes a loopback caller for its proxy, which names the client.
                .header("x-real-ip", "127.0.0.1")
                .send()
                .await?
                .json()
                .await?;
            inventory_text(&health, self.saved.executor)
                .context("The service reports no inventory of this maker")
        }
        .await;
        match inventory {
            Ok(inventory) => format!("{address} Its inventory is {inventory}."),
            Err(_) => format!(
                "{address} Its inventory is unknown: the service is not running, or its maker has not read it."
            ),
        }
    }

    /// Why nothing may be dropped now. Reads only.
    async fn refusals(
        &self,
        journal: Option<&Journal>,
        databases: &[Database],
    ) -> Result<Vec<String>> {
        let mut found = self.journal_blockers(journal).await?;
        for database in databases {
            let reasons = refusals(&database.client, &self.saved, &database.own).await?;
            found.extend(named(database, reasons));
        }
        Ok(found)
    }

    /// Work that still needs the saved deployment or a finality check.
    async fn journal_blockers(&self, journal: Option<&Journal>) -> Result<Vec<String>> {
        let Some(journal) = journal else {
            return Ok(Vec::new());
        };
        // A batch has a separate signer. Even a mined batch still needs the slot
        // records until BatchCommand::Finish clears it from the journal.
        let mut blockers = Vec::new();
        if journal.data.batch.is_some() {
            blockers.push("A batch transaction still needs recovery. Resume the current deployment and let the batch finish before resetting.".into());
        }
        if journal.data.records.values().any(|r| r.pending_follow_up()) {
            blockers.push("A payment consolidation is unfinished. Resume the current deployment and let it finish before resetting.".into());
        }
        if !journal
            .data
            .records
            .values()
            .any(|record| record.signed.is_some())
            && journal.data.nonce_repair.is_none()
            && journal.data.rfq_bundle.is_none()
        {
            return Ok(blockers);
        }
        let rpc = Rpc::new().context(StartupFailure("Invalid or missing SEAL_RPC_URL."))?;
        // Nonces read from another chain would prove nothing.
        let chain = rpc.request("eth_chainId", json!([])).await;
        ensure!(
            chain.is_ok_and(|id| number(&id).ok() == Some(self.saved.chain_id)),
            StartupFailure(
                "The RPC does not answer for this chain, so signed transactions cannot be shown to be final. This run dropped and replaced nothing."
            )
        );
        blockers.extend(unfinalized(&rpc, &self.saved, journal).await?);
        Ok(blockers)
    }

    /// Why this command's own work on files would fail, found before anything changes: a file it
    /// cannot replace, or a directory it cannot move into the backup.
    fn obstacles(&self) -> Result<Vec<String>> {
        let state = self.state()?;
        let mut found = Vec::new();
        for (path, name) in [
            (&self.env_file, "The private environment file"),
            (&self.config_file, "SEAL_RELAYER_CONFIG"),
        ] {
            // What replacing it does, up to the rename.
            let replaceable = standalone::staged(path, b"").and_then(|staged| remove(&staged));
            if replaceable.is_err() {
                found.push(format!(
                    "{name} cannot be replaced: it must be a regular file this account owns, not a link."
                ));
            }
        }
        let probe = standalone::staged(&self.journal.with_file_name(MARKER), b"")?;
        let me = fs::metadata(&probe)?.uid();
        remove(&probe)?;
        let device = fs::metadata(state)?.dev();
        let mut moved = vec![self.journal.clone(), journal::fee_ledger(&self.journal)];
        moved.extend(self.archives()?);
        for (name, stays) in WALLETS {
            let directory = state.join(name);
            moved.push(directory.clone());
            for path in entries(&directory)? {
                if stays.is_none_or(|stays| !path.ends_with(stays)) {
                    tree(&path, &mut moved)?;
                }
            }
        }
        for path in moved {
            let Ok(info) = fs::symlink_metadata(&path) else {
                continue;
            };
            let obstacle = if info.is_symlink() {
                "is a link"
            } else if info.dev() != device {
                "is on another filesystem than the journal"
            } else if me != 0 && info.uid() != me {
                "belongs to another account"
            } else {
                continue;
            };
            found.push(format!("{} {obstacle}.", path.display()));
        }
        Ok(found)
    }

    /// Removes what an interrupted write of a file holding secrets left beside it.
    fn remove_temporaries(&self, backup: &Path) -> Result<()> {
        let marker = self.journal.with_file_name(MARKER);
        for path in [
            self.env_file.clone(),
            self.config_file.clone(),
            marker,
            backup.join("private.env"),
            backup.join("config.json"),
        ] {
            let prefix = path.with_extension("setup-");
            let directory = path.parent().context("Missing private directory")?;
            for entry in entries(directory)? {
                let left = entry
                    .to_str()
                    .and_then(|entry| entry.strip_prefix(prefix.to_str()?))
                    .is_some_and(|rest| crypto::fixed::<8>(rest).is_ok());
                if left {
                    remove(&entry)?;
                }
            }
            sync(directory)?;
        }
        for temporary in
            self.beside_journal(|name| name.starts_with(".journal-") && name.ends_with(".tmp"))?
        {
            remove(&temporary)?;
        }
        Ok(())
    }

    /// Drops everything, in an order another run can finish. `held` are the databases, each in a
    /// transaction that has dropped its data. `reached` is called after each step.
    async fn execute(
        &self,
        held: &[Held<'_>],
        reached: impl Fn(&str) -> Result<()>,
    ) -> Result<PathBuf> {
        let state = self.state()?;
        let marker = self.journal.with_file_name(MARKER);
        let name = match fs::read_to_string(&marker) {
            Ok(name) => name,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                let name = format!("reset-backup-{}", hex::encode(&crypto::random_key()[..8]));
                standalone::replace_private(&marker, name.as_bytes())?;
                name
            }
            Err(error) => return Err(error.into()),
        };
        ensure!(
            name.starts_with("reset-backup-") && !name.contains('/'),
            StartupFailure("The reset marker beside the journal is not valid.")
        );
        let backup = state.join(name);
        reached("marker")?;

        private_dir(&backup)?;
        let ledger = journal::fee_ledger(&self.journal);
        // Preserve a self-contained backup of both files before rotating any keys.
        let private = backup.join("private.env");
        if !private.exists() {
            standalone::replace_private(
                &private,
                standalone::snapshot(&self.env_source)?.as_bytes(),
            )?;
        }
        for (from, name) in [
            (&self.config_file, "config.json"),
            (&self.journal, "journal.bin"),
            (&ledger, "fee-notes.jsonl"),
        ] {
            let copy = backup.join(name);
            // The first run's copy is the one to keep: a second may already see new keys.
            if from.exists() && !copy.exists() {
                standalone::replace_private(&copy, &Zeroizing::new(fs::read(from)?))?;
            }
        }
        // The storage limits are the operator's, and the only settings in a dropped schema.
        let saved_limits = backup.join("limits.json");
        if !saved_limits.exists() {
            let all: BTreeMap<_, _> = held.iter().map(|held| (held.name, &held.limits)).collect();
            standalone::replace_private(&saved_limits, &serde_json::to_vec_pretty(&all)?)?;
        }
        sync(state)?;
        reached("settings backed up")?;

        let text = Zeroizing::new(fs::read_to_string(&self.env_file)?);
        let settings = self
            .keys
            .env
            .each_ref()
            .map(|(name, value)| (*name, (**value).clone()));
        let text = Zeroizing::new(standalone::with_settings(&text, &settings, &SUPERSEDED)?);
        standalone::replace_private(&self.env_file, text.as_bytes())?;
        reached("environment")?;
        standalone::replace_private(&self.config_file, &serde_json::to_vec_pretty(&self.edited)?)?;
        reached("configuration")?;

        for (name, stays) in WALLETS {
            move_entries(&state.join(name), &backup.join(name), stays)?;
        }
        let archives = self.archives()?;
        let journals = backup.join("journals");
        if !archives.is_empty() {
            private_dir(&journals)?;
        }
        for archive in archives {
            let name = archive.file_name().context("Invalid journal path")?;
            fs::rename(&archive, journals.join(name))?;
            sync(&journals)?;
        }
        make_private(&backup)?;
        sync(&backup)?;
        sync(state)?;
        reached("wallets")?;

        remove(&ledger)?;
        self.remove_temporaries(&backup)?;
        if let Some(mut journal) = self.open_journal()? {
            let mut next = journal.data.clone();
            next.records.clear();
            next.fee_notes.clear();
            next.earnings = None;
            next.credited.clear();
            journal.commit(next)?;
        }
        reached("journal")?;

        let saved: BTreeMap<String, BTreeMap<String, i64>> =
            serde_json::from_slice(&fs::read(&saved_limits)?)?;
        for held in held {
            held.client
                .batch_execute("COMMIT")
                .await
                .context(StartupFailure(
                    "The database refused the reset. Run it again to finish.",
                ))?;
            reached(&format!("{} dropped", held.name))?;
        }
        for held in held {
            if let Some(saved) = saved.get(held.name) {
                restore_limits(held.client, saved).await?;
            }
            reached(held.name)?;
        }
        remove(&marker)?;
        sync(state)?;
        Ok(backup)
    }
}

/// Runs `reset`. Without `execute` it reports and changes nothing.
pub async fn run(root: &Path, env_file: &Path, options: Options) -> Result<()> {
    let instance = Instance::load(root, env_file)?;
    if let Some(backup) = reset(instance, options).await? {
        println!(
            "Reset complete. The previous environment, configuration, journals, fee ledger and wallets are in {}, readable only by this account. Delete it once nothing there is needed.",
            backup.display()
        );
    }
    Ok(())
}

const SEPOLIA: u64 = 11_155_111;

/// The order of BN254's scalar field: the fee spending keys of the release before the hash-based
/// pool's were one element of it.
const BN254_ORDER: &str =
    "21888242871839275222246405745257275088548364400416034343698204186575808495617";

/// Why `make run` resets a Sepolia relayer before it starts.
#[derive(Debug, PartialEq, Eq)]
enum Upgrade {
    /// A release before X-Wing encryption wrote the private environment: X25519 secrets
    /// (`SEAL_SUBMISSION_PRIVATE_KEY`, `SEAL_FEE_VIEWING_PRIVATE_KEY`) and no seeds.
    BeforeXWing,
    /// The X-Wing release of the BN254 pool wrote it: `SEAL_FEE_SPEND_KEY` is one BN254 field
    /// element, beside `SEAL_FEE_VIEWING_SEED`, where this release reads eight KoalaBear elements.
    Bn254FeeKey,
    /// A reset did not finish: its marker is beside the journal.
    Unfinished,
}

impl Upgrade {
    fn notice(&self) -> &'static str {
        match self {
            Self::BeforeXWing => {
                "This Sepolia relayer's keys are from a release before X-Wing encryption, which this release cannot read. Resetting its relayer data once, then starting."
            }
            Self::Bn254FeeKey => {
                "This Sepolia relayer's fee key is from the release before the hash-based pool (one BN254 element in SEAL_FEE_SPEND_KEY), which this release cannot read. Resetting its relayer data once, then starting."
            }
            Self::Unfinished => {
                "An earlier reset of this Sepolia relayer did not finish. Finishing it, then starting."
            }
        }
    }
}

/// Which earlier release wrote this private environment and saved configuration, when this release
/// cannot read them and each key has exactly that release's form. Anything else is `None`, so an
/// environment that is damaged or edited by hand is never reset: `run` then names the key it
/// cannot read.
///
/// - Before X-Wing: both X25519 secrets are set, neither seed is present, and the saved submission
///   key is an X25519 public key (32 bytes).
/// - The BN254 pool's release: `SEAL_FEE_SPEND_KEY` is not this release's form (`FeeKey::parse`
///   refuses it) and is that release's, one decimal nonzero element below the BN254 order;
///   `SEAL_FEE_VIEWING_SEED` and `SEAL_SUBMISSION_SEED` are 32-byte hex; the saved configuration
///   publishes that seed's X-Wing key as `submissionKey` and still carries `feePrecommitment`, which
///   this release neither writes nor parses.
fn written_by(
    values: &BTreeMap<String, String>,
    saved: impl FnOnce() -> Result<Value>,
) -> Result<Option<Upgrade>> {
    let value = |key: &str| {
        values
            .get(key)
            .map(|value| value.trim())
            .filter(|value| !value.is_empty())
    };
    let before_xwing = SUPERSEDED[..2].iter().all(|key| value(key).is_some())
        && ["SEAL_SUBMISSION_SEED", "SEAL_FEE_VIEWING_SEED"]
            .iter()
            .all(|key| !values.contains_key(*key));
    let bn254 = || -> Option<[u8; 32]> {
        let spend = value("SEAL_FEE_SPEND_KEY")?;
        let order = U256::from_str_radix(BN254_ORDER, 10).ok()?;
        let element = crate::config::uint(spend).ok()?;
        (crate::domain::stark::FeeKey::parse(spend).is_err()
            && !element.is_zero()
            && element < order
            && crypto::fixed::<32>(value("SEAL_FEE_VIEWING_SEED")?).is_ok())
        .then_some(())?;
        crypto::fixed::<32>(value("SEAL_SUBMISSION_SEED")?).ok()
    };
    let found = if before_xwing {
        let saved = saved()?;
        (saved["submissionKey"]
            .as_str()
            .is_some_and(|key| crypto::fixed::<32>(key).is_ok()))
        .then_some(Upgrade::BeforeXWing)
    } else if let Some(seed) = bn254().map(Zeroizing::new) {
        let saved = saved()?;
        let published = crypto::SubmissionKeys::new(&seed).public().prefixed();
        (saved["feePrecommitment"].is_string()
            && saved["submissionKey"]
                .as_str()
                .is_some_and(|key| key.eq_ignore_ascii_case(&published)))
        .then_some(Upgrade::Bn254FeeKey)
    } else {
        None
    };
    Ok(found)
}

/// Before `make run` starts a Sepolia relayer whose private environment an earlier release wrote,
/// or whose reset did not finish: resets it with its saved pool as the confirmation, so nothing is
/// read from the standard input, and says where the backup is. The executor, its nonce and daily
/// spending stay, and `run` then moves the configuration to the selected deployment. On any other
/// chain, and for any environment `written_by` does not recognize, it changes nothing.
pub async fn upgrade_for_run(root: &Path, env_file: &Path) -> Result<()> {
    let values = standalone::private_env(env_file)?;
    let unfinished = env::var_os("SEAL_JOURNAL_PATH")
        .filter(|path| !path.is_empty())
        .is_some_and(|path| pending(Path::new(&path)));
    let found = if unfinished {
        Some(Upgrade::Unfinished)
    } else {
        written_by(&values, Config::read_file)?
    };
    let Some(found) = found else {
        return Ok(());
    };
    if Config::read_file()?["chainId"].as_u64() != Some(SEPOLIA) {
        return Ok(());
    }
    let instance = Instance::load(root, env_file)?;
    if instance.saved.chain_id != SEPOLIA || instance.selected.chain_id != SEPOLIA {
        return Ok(());
    }
    println!("{}", found.notice());
    let executor = instance.saved.executor;
    let options = Options {
        execute: true,
        mainnet: false,
        pool: Some(instance.saved.pool.to_string()),
    };
    if let Some(backup) = reset(instance, options).await? {
        println!(
            "Upgraded this Sepolia relayer: its account and note data were dropped, its submission and fee keys replaced, and executor {executor} kept with its nonce and daily spending. The previous environment, configuration, journal, fee ledger and maker wallet are in {}, readable only by this account.",
            backup.display()
        );
    }
    Ok(())
}

/// Reports, and with `execute` drops the data and returns the backup directory.
async fn reset(instance: Instance, options: Options) -> Result<Option<PathBuf>> {
    let mainnet = matches!(instance.saved.chain_id, 1 | 8453);
    let mut blockers = Vec::new();
    // Both held until the end, by a dry run too: no service can start on what this command uses.
    let lock = standalone::executor_lock(&instance.saved)?;
    let mut listener = None;
    if lock.try_lock().is_err() {
        blockers.push("The service or its hosted maker is running. Stop it first.".to_owned());
    } else {
        // An instance under another account holds another lock file, but the same port.
        match tokio::net::TcpListener::bind(bind()?).await {
            Ok(bound) => listener = Some(bound),
            Err(_) => blockers.push(
                "Another process listens on SEAL_BIND. Stop the service before retrying.".into(),
            ),
        }
    }
    let mut wallets = Vec::new();
    for (name, _) in WALLETS {
        let path = instance.state()?.join(name).join("wallet.sqlite3.lock");
        if let Ok(file) = fs::File::options().write(true).open(&path) {
            if file.try_lock().is_err() {
                blockers.push(format!("A seal command is using the {name} wallet."));
            }
            wallets.push(file);
        }
    }
    let _database = match postgres::Cluster::owned()? {
        Some(cluster) if cluster.initialized() => start_stopped(cluster, listener.is_none())?,
        _ => None,
    };
    let journal = instance.open_journal()?;
    let databases = open(&instance.databases).await?;
    blockers.extend(instance.refusals(journal.as_ref(), &databases).await?);
    for line in instance.report(journal.as_ref(), &databases).await? {
        println!("{line}");
    }
    if pending(&instance.journal) {
        println!("An earlier reset did not finish. --execute finishes it.");
    }
    refused(&blockers);
    if !options.execute {
        println!(
            "Dry run: nothing was dropped or replaced. Use reset --execute{} to drop this data.",
            if mainnet { " --mainnet" } else { "" }
        );
        return Ok(None);
    }
    ensure!(blockers.is_empty(), REFUSED);
    ensure!(
        !mainnet || options.mainnet,
        StartupFailure(
            "This service is on a production network. reset --execute also needs --mainnet. This run dropped and replaced nothing."
        )
    );
    let answer = match options.pool {
        Some(pool) => pool,
        None => {
            eprintln!("Type the pool address to drop this data:");
            let mut answer = String::new();
            io::stdin().read_line(&mut answer)?;
            answer
        }
    };
    ensure!(
        confirms(&answer, &instance.saved),
        StartupFailure(
            "That is not this service's pool address. This run dropped and replaced nothing."
        )
    );
    // Again, since the answer may have taken a while; then with the data locked.
    let mut blockers = instance.refusals(journal.as_ref(), &databases).await?;
    blockers.extend(instance.obstacles()?);
    let mut held = Vec::new();
    for database in &databases {
        if !blockers.is_empty() {
            break;
        }
        match hold(database, &instance.saved).await? {
            Ok(dropped) => held.push(dropped),
            Err(reasons) => blockers.extend(named(database, reasons)),
        }
    }
    refused(&blockers);
    // Leaving here closes every connection, which undoes what its transaction dropped.
    ensure!(blockers.is_empty(), REFUSED);
    drop(journal);
    let backup = instance.execute(&held, |_| Ok(())).await?;
    drop((listener, wallets, lock));
    Ok(Some(backup))
}

const REFUSED: StartupFailure = StartupFailure(
    "reset was refused for the reasons above. This run dropped and replaced nothing.",
);

fn refused(blockers: &[String]) {
    for blocker in blockers {
        println!("Refused: {blocker}");
    }
}

fn named(database: &Database, reasons: Vec<String>) -> impl Iterator<Item = String> {
    let name = database.name;
    reasons
        .into_iter()
        .map(move |reason| format!("{name}: {reason}"))
}

fn confirms(answer: &str, config: &Config) -> bool {
    answer.trim().parse::<Address>().ok() == Some(config.pool)
}

fn bind() -> Result<SocketAddr> {
    Ok(env::var("SEAL_BIND")
        .unwrap_or("127.0.0.1:8789".into())
        .parse()?)
}

/// `saved` with the new public keys in place of whatever it held.
fn with_public_keys(mut saved: Value, keys: &Keys) -> Result<Value> {
    let fields = saved
        .as_object_mut()
        .context(StartupFailure("SEAL_RELAYER_CONFIG is not a JSON object."))?;
    for (field, value) in &keys.public {
        fields.insert((*field).to_owned(), json!(value));
    }
    Ok(saved)
}

/// Every database the private environment names.
fn databases(set: impl Fn(&str) -> Option<String>) -> Result<Vec<(&'static str, Pool)>> {
    let mut seen = BTreeSet::new();
    let mut found = Vec::new();
    for name in ["SEAL_DATABASE_URL", "SEAL_TRANSFER_DATABASE_URL"] {
        if let Some(url) = set(name).filter(|url| seen.insert(url.clone())) {
            let pool = db::lazy_pool(&url).context(StartupFailure(
                "A database URL is invalid. Use a PostgreSQL URL with verified TLS.",
            ))?;
            ensure!(
                !db::pooled(&url),
                StartupFailure(
                    "A database URL names a transaction pooler, through which other sessions cannot be seen. Set the database's direct URL for reset."
                )
            );
            found.push((name, pool));
        }
    }
    Ok(found)
}

/// One actual database, however many URLs name it.
struct Database {
    name: &'static str,
    client: deadpool_postgres::Object,
    /// This command's own sessions there.
    own: Vec<i32>,
}

async fn open(pools: &[(&'static str, Pool)]) -> Result<Vec<Database>> {
    let mut found: Vec<(String, String, Database)> = Vec::new();
    for (name, pool) in pools {
        let client = pool.get().await.context(StartupFailure(
            "Cannot connect to the database. Check the URL and availability.",
        ))?;
        let row = client
            .query_one(
                "SELECT pg_postmaster_start_time()::text||' '||oid, current_user::text, pg_backend_pid()
                 FROM pg_database WHERE datname=current_database()",
                &[],
            )
            .await?;
        let (identity, role, pid): (String, String, i32) = (row.get(0), row.get(1), row.get(2));
        if let Some((_, first, database)) = found.iter_mut().find(|(id, ..)| *id == identity) {
            // Each would own what it creates again, and the other could not use it.
            ensure!(
                *first == role,
                StartupFailure(
                    "Two database URLs name one database under different roles. Use one role that owns the service's schemas in all of them. This run dropped and replaced nothing."
                )
            );
            database.own.push(pid);
        } else {
            let own = vec![pid];
            found.push((identity, role, Database { name, client, own }));
        }
    }
    Ok(found.into_iter().map(|(.., database)| database).collect())
}

/// Whether this database holds the tables, and how many rows each has.
async fn census(client: &tokio_postgres::Client) -> Result<Vec<(String, i64)>> {
    let rows = client
        .query(
            "SELECT format('%I.%I',n.nspname,c.relname)
             FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
             WHERE c.relkind IN ('r','p') AND n.nspname=ANY($1) ORDER BY 1",
            &[&&DROPPED[..]],
        )
        .await?;
    let mut tables = Vec::new();
    for row in rows {
        let table: String = row.get(0);
        let count = client
            .query_one(&format!("SELECT count(*) FROM {table}"), &[])
            .await
            .context(StartupFailure(
                "The database role may not read the service's tables. Use the role that owns them.",
            ))?
            .get(0);
        tables.push((table, count));
    }
    Ok(tables)
}

/// Sessions on this database that are not this command's. An idle one is enough: another executor's
/// lane may hold data here that shows no live work.
async fn sessions(client: &tokio_postgres::Client, own: &[i32]) -> Result<Vec<String>> {
    // A transaction otherwise keeps the list it read first.
    client
        .batch_execute("SELECT pg_stat_clear_snapshot()")
        .await?;
    let rows = client
        .query(
            "SELECT coalesce(usename::text,'unknown'), pid FROM pg_stat_activity
             WHERE datname=current_database() AND usesysid IS NOT NULL AND NOT pid=ANY($1)",
            &[&own],
        )
        .await?;
    Ok(rows
        .iter()
        .map(|row| {
            let (role, pid): (String, i32) = (row.get(0), row.get(1));
            format!("a session of role {role} (process {pid}) is connected. Stop every service, worker and client that uses this database.")
        })
        .collect())
}

/// Why this database cannot be reset now. Reads only.
async fn refusals(
    client: &tokio_postgres::Client,
    config: &Config,
    own: &[i32],
) -> Result<Vec<String>> {
    let mut found = sessions(client, own).await?;
    // Grants the next start does not need again are no reason to refuse: those in `seal_relayer`,
    // which no start creates, and those to the roles of the split service earlier releases had.
    let granted: Vec<String> = client
        .query_one(
            "SELECT coalesce(array_agg(DISTINCT format('%s on %s',coalesce(r.rolname,'PUBLIC'),x.name)),'{}')
             FROM (
               SELECT n.nspname, n.nspname::text AS name, n.nspowner AS owner, n.nspacl AS acl, 's' AS kind FROM pg_namespace n
               UNION ALL SELECT n.nspname, format('%I.%I',n.nspname,c.relname), c.relowner, c.relacl, 'c' FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
               UNION ALL SELECT n.nspname, format('%I.%I',n.nspname,c.relname), c.relowner, a.attacl, 'c' FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
               UNION ALL SELECT n.nspname, format('%I.%I',n.nspname,p.proname), p.proowner, p.proacl, 'f' FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
             ) x JOIN pg_namespace s ON s.nspname=x.nspname CROSS JOIN LATERAL aclexplode(x.acl) g
             LEFT JOIN pg_roles r ON r.oid=g.grantee
             WHERE x.nspname=ANY($1) AND g.grantee<>x.owner AND g.grantee<>s.nspowner
               AND NOT (x.kind='f' AND g.grantee=0)
               AND x.nspname<>'seal_relayer' AND NOT coalesce(starts_with(r.rolname,'seal_relay_'),false)",
            &[&&DROPPED[..]],
        )
        .await?
        .get(0);
    if !granted.is_empty() {
        found.push(format!(
            "these grants would be lost: {}. Revoke them first, and grant them again after the next start.",
            granted.join(", ")
        ));
    }
    let unowned: Vec<String> = client
        .query_one(
            "SELECT coalesce(array_agg(nspname::text ORDER BY nspname),'{}') FROM pg_namespace
             WHERE nspname=ANY($1) AND NOT pg_has_role(nspowner,'USAGE')",
            &[&&DROPPED[..]],
        )
        .await?
        .get(0);
    let create: bool = client
        .query_one(
            "SELECT has_database_privilege(current_database(),'CREATE')
               OR NOT EXISTS(SELECT 1 FROM pg_namespace WHERE nspname=ANY($1))",
            &[&&DROPPED[..]],
        )
        .await?
        .get(0);
    if !unowned.is_empty() {
        found.push(format!(
            "this role does not own {}. Use the database owner.",
            unowned.join(", ")
        ));
    }
    if !create {
        found.push(
            "this role may not create schemas, so the next start could not restore them. Grant it CREATE on the database, or use the database owner.".into(),
        );
    }
    if !found.is_empty() {
        return Ok(found);
    }
    // Another executor's lane keeps its live work here too, and would lose it.
    let executor = config.executor.to_string().to_lowercase();
    for (schema, table, query) in [
        (
            "seal_deferred",
            "intents",
            "SELECT DISTINCT lower(executor) FROM seal_deferred.intents
             WHERE lower(executor)<>$1 AND deadline>extract(epoch FROM now())",
        ),
        (
            "seal_lanes",
            "reservations",
            "SELECT DISTINCT lower(lane) FROM seal_lanes.reservations
             WHERE lower(lane)<>$1 AND expires_at>extract(epoch FROM now())",
        ),
    ] {
        if !db::table_exists(client, schema, table).await? {
            continue;
        }
        for row in client.query(query, &[&executor]).await? {
            found.push(format!(
                "{} is using it. Stop it, and let its requests expire.",
                row.get::<_, String>(0)
            ));
        }
    }
    // Reset drops the entire schema. Include this executor and other pools.
    for executor in crate::batch::store::unfinished(client, None).await? {
        found.push(format!(
            "{executor} has unfinished batch work. Resume it on its original pool and let recovery finish."
        ));
    }
    Ok(found)
}

/// A database whose transaction has dropped the data and waits to commit.
struct Held<'a> {
    name: &'static str,
    client: &'a tokio_postgres::Client,
    limits: BTreeMap<String, i64>,
}

/// What does not belong to the dropped schemas, and would vanish with them if it depended on them.
const OUTSIDE: &str = "
SELECT x.what FROM (
  SELECT c.relnamespace AS ns, format('relation %I.%I',n.nspname,c.relname) AS what FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  UNION ALL SELECT c.relnamespace, format('column %I.%I.%I',n.nspname,c.relname,a.attname) FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE a.attnum>0 AND NOT a.attisdropped
  UNION ALL SELECT c.relnamespace, format('default of %I.%I.%s',n.nspname,c.relname,d.adnum) FROM pg_attrdef d JOIN pg_class c ON c.oid=d.adrelid JOIN pg_namespace n ON n.oid=c.relnamespace
  UNION ALL SELECT c.relnamespace, format('constraint %I of %I.%I',k.conname,n.nspname,c.relname) FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
  UNION ALL SELECT c.relnamespace, format('trigger %I of %I.%I',t.tgname,n.nspname,c.relname) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE NOT t.tgisinternal
  UNION ALL SELECT c.relnamespace, format('rule %I of %I.%I',w.rulename,n.nspname,c.relname) FROM pg_rewrite w JOIN pg_class c ON c.oid=w.ev_class JOIN pg_namespace n ON n.oid=c.relnamespace
  UNION ALL SELECT c.relnamespace, format('policy %I of %I.%I',l.polname,n.nspname,c.relname) FROM pg_policy l JOIN pg_class c ON c.oid=l.polrelid JOIN pg_namespace n ON n.oid=c.relnamespace
  UNION ALL SELECT p.pronamespace, format('function %I.%I, %s',n.nspname,p.proname,p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
  UNION ALL SELECT t.typnamespace, format('type %I.%I',n.nspname,t.typname) FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
  UNION ALL SELECT 11::oid, format('constraint %I of domain %s',k.conname,k.contypid) FROM pg_constraint k JOIN pg_type t ON t.oid=k.contypid JOIN pg_namespace n ON n.oid=t.typnamespace WHERE NOT n.nspname=ANY($1)
  UNION ALL SELECT o.oprnamespace, format('operator %s, %s',o.oprname,o.oid) FROM pg_operator o
  UNION ALL SELECT 11::oid, format('cast from %s to %s',k.castsource::regtype,k.casttarget::regtype) FROM pg_cast k
  UNION ALL SELECT 11::oid, format('default privileges %s in %s',d.defaclobjtype,d.defaclnamespace::regnamespace) FROM pg_default_acl d WHERE d.defaclnamespace<>0
  UNION ALL SELECT 11::oid, format('extension %I',e.extname) FROM pg_extension e
  UNION ALL SELECT 11::oid, format('table %s of publication %I',r.prrelid,b.pubname) FROM pg_publication_rel r JOIN pg_publication b ON b.oid=r.prpubid
  UNION ALL SELECT 11::oid, format('event trigger %I',v.evtname) FROM pg_event_trigger v
) x LEFT JOIN pg_namespace n ON n.oid=x.ns
WHERE n.nspname IS NULL OR NOT (n.nspname=ANY($1) OR n.nspname ~ '^pg_(toast|temp)')";

/// Drops in a transaction it leaves open, after locking what it re-reads: the tables that show
/// another lane's work. An older database's tables go with their schema, so the next start creates
/// the current ones. Reasons mean the transaction was undone and nothing changed.
async fn hold<'a>(
    database: &'a Database,
    config: &Config,
) -> Result<std::result::Result<Held<'a>, Vec<String>>> {
    let client: &tokio_postgres::Client = &database.client;
    let reasons = match drop_data(client, config, &database.own).await {
        Ok((limits, reasons)) if reasons.is_empty() => {
            return Ok(Ok(Held {
                name: database.name,
                client,
                limits,
            }));
        }
        Ok((_, reasons)) => reasons,
        Err(error) => {
            // PostgreSQL's own words name objects and hold no credential.
            let refused = error
                .downcast_ref::<tokio_postgres::Error>()
                .and_then(tokio_postgres::Error::as_db_error)
                .context(StartupFailure(
                    "The database connection failed. This run dropped and replaced nothing.",
                ))?;
            vec![format!(
                "the database refused: {}. {}",
                refused.message(),
                refused.detail().unwrap_or_default()
            )]
        }
    };
    client.batch_execute("ROLLBACK").await?;
    Ok(Err(reasons))
}

async fn drop_data(
    client: &tokio_postgres::Client,
    config: &Config,
    own: &[i32],
) -> Result<(BTreeMap<String, i64>, Vec<String>)> {
    client
        .batch_execute(
            "BEGIN ISOLATION LEVEL READ COMMITTED; SET LOCAL statement_timeout='120s'; SET LOCAL lock_timeout='10s'; SET LOCAL idle_in_transaction_session_timeout=0",
        )
        .await?;
    let lanes: Option<String> = client
        .query_one(
            "SELECT string_agg(format('%I.%I',n.nspname,c.relname),',' ORDER BY n.nspname,c.relname)
             FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
             WHERE c.relkind IN ('r','p') AND n.nspname IN ('seal_deferred','seal_lanes','seal_batch')",
            &[],
        )
        .await?
        .get(0);
    if let Some(tables) = lanes {
        client
            .batch_execute(&format!("LOCK TABLE {tables} IN ACCESS EXCLUSIVE MODE"))
            .await?;
    }
    // Read committed, so this sees what was committed while the lock was awaited.
    let mut reasons = refusals(client, config, own).await?;
    let limits = limits(client).await?;
    if !reasons.is_empty() {
        return Ok((limits, reasons));
    }
    let outside = || async {
        let rows = client.query(OUTSIDE, &[&&DROPPED[..]]).await?;
        let names = rows.iter().map(|row| row.get::<_, String>(0));
        anyhow::Ok(names.collect::<BTreeSet<_>>())
    };
    let before = outside().await?;
    for schema in DROPPED {
        client
            .batch_execute(&format!("DROP SCHEMA IF EXISTS {schema} CASCADE"))
            .await?;
    }
    let lost: Vec<_> = before.difference(&outside().await?).cloned().collect();
    if !lost.is_empty() {
        reasons.push(format!(
            "these depend on the service's schemas and would be lost: {}. Remove or move them first.",
            lost.join(", ")
        ));
    }
    // One that connected before everything was locked could have written.
    reasons.extend(sessions(client, own).await?);
    Ok((limits, reasons))
}

/// The schemas whose `state` row holds a storage limit, with the migrations that create them.
const LIMITED: [(&str, &str); 1] = [("seal_delivery", crate::storage::delivery::SCHEMA)];

async fn limits(client: &tokio_postgres::Client) -> Result<BTreeMap<String, i64>> {
    let mut found = BTreeMap::new();
    for (schema, _) in LIMITED {
        let limited: bool = client
            .query_one(
                "SELECT EXISTS(SELECT 1 FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
                 JOIN pg_namespace n ON n.oid=c.relnamespace
                 WHERE n.nspname=$1 AND c.relname='state' AND a.attname='max_bytes')",
                &[&schema],
            )
            .await?
            .get(0);
        if limited {
            let query = format!("SELECT max_bytes FROM {schema}.state WHERE id");
            if let Some(row) = client.query_opt(&query, &[]).await? {
                found.insert(schema.to_owned(), row.get(0));
            }
        }
    }
    Ok(found)
}

async fn restore_limits(
    client: &tokio_postgres::Client,
    saved: &BTreeMap<String, i64>,
) -> Result<()> {
    for (schema, migrations) in LIMITED {
        if let Some(limit) = saved.get(schema) {
            client.batch_execute(migrations).await?;
            let update = format!("UPDATE {schema}.state SET max_bytes=$1 WHERE id");
            client.execute(&update, &[limit]).await?;
        }
    }
    Ok(())
}

/// The journal's signed transactions `rpc` cannot show to be final, each named.
async fn unfinalized(rpc: &Rpc, config: &Config, journal: &Journal) -> Result<Vec<String>> {
    let mut found = Vec::new();
    for (id, record) in &journal.data.records {
        if record.signed.is_some()
            && restart::reconcile(&mut record.clone(), config, rpc)
                .await
                .is_err()
        {
            found.push(format!(
                "Signed transaction {} of request {id} is not shown to be final. Wait, then retry.",
                record.hash.as_deref().unwrap_or("with no hash")
            ));
        }
    }
    if let Some(bundle) = &journal.data.rfq_bundle {
        use alloy::consensus::{Transaction, transaction::SignerRecoverable};
        let tx = super::nonce::decode(&bundle.raw)?;
        ensure!(
            tx.recover_signer()? == config.executor && tx.chain_id() == Some(config.chain_id),
            "Saved RFQ identity mismatch"
        );
        if !super::nonce::finalized_nonce(config, rpc, &rpc.head(config).await?, tx.nonce()).await?
        {
            found.push("RFQ bundle is not final. Wait, then retry.".to_owned());
        }
    }
    if let Some(repair) = &journal.data.nonce_repair {
        let finalized = rpc
            .request("eth_getBlockByNumber", json!(["finalized", false]))
            .await?;
        let used = number(
            &rpc.request(
                "eth_getTransactionCount",
                json!([config.executor, finalized["number"]]),
            )
            .await?,
        )?;
        if repair["nonce"].as_u64().is_none_or(|nonce| used <= nonce) {
            found.push(format!(
                "Nonce replacement {} is not final. Wait, then retry.",
                repair["hash"].as_str().unwrap_or("with no hash")
            ));
        }
    }
    Ok(found)
}

fn entries(directory: &Path) -> Result<Vec<PathBuf>> {
    match fs::read_dir(directory) {
        Ok(found) => {
            let mut paths = found
                .map(|entry| Ok(entry?.path()))
                .collect::<Result<Vec<_>>>()?;
            paths.sort();
            Ok(paths)
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(error.into()),
    }
}

/// `path` and everything below it, following no link.
fn tree(path: &Path, found: &mut Vec<PathBuf>) -> Result<()> {
    found.push(path.to_path_buf());
    if fs::symlink_metadata(path)?.is_dir() {
        for entry in entries(path)? {
            tree(&entry, found)?;
        }
    }
    Ok(())
}

/// Moves what `from` holds, except `stays`, into `to`. Repeatable.
fn move_entries(from: &Path, to: &Path, stays: Option<&str>) -> Result<()> {
    for path in entries(from)? {
        let name = path.file_name().context("Invalid private file")?;
        if stays.is_some_and(|stays| name == stays) {
            continue;
        }
        private_dir(to)?;
        fs::rename(&path, to.join(name))?;
        sync(to)?;
        sync(from)?;
    }
    Ok(())
}

/// Files 0600 and directories 0700, following no link.
fn make_private(directory: &Path) -> Result<()> {
    fs::set_permissions(directory, fs::Permissions::from_mode(0o700))?;
    for path in entries(directory)? {
        let kind = fs::symlink_metadata(&path)?.file_type();
        if kind.is_dir() {
            make_private(&path)?;
        } else if kind.is_file() {
            fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
        }
    }
    Ok(())
}

fn remove(path: &Path) -> Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error.into()),
        _ => Ok(()),
    }
}

fn sync(directory: &Path) -> Result<()> {
    Ok(fs::File::open(directory)?.sync_all()?)
}

/// Starts this service's own PostgreSQL for the command and stops it afterwards, unless it is
/// already serving: then it is the running service's, or was left by one that did not stop it, and
/// stays as it is.
fn start_stopped(cluster: postgres::Cluster, unclaimed: bool) -> Result<Option<postgres::Running>> {
    if cluster.running() {
        return Ok(None);
    }
    // Started now, it could be stopped again under a service that has begun to use it.
    ensure!(
        !unclaimed,
        StartupFailure("The service is starting or stopping. Wait, then retry.")
    );
    Ok(Some(postgres::Running::start(cluster).context(
        StartupFailure("Owned PostgreSQL did not start. Inspect server.log in its data directory."),
    )?))
}

/// What `/relay/health` of this executor's service says its maker holds.
fn inventory_text(health: &Value, executor: Address) -> Option<String> {
    let reported: Address = health["executor"]["address"].as_str()?.parse().ok()?;
    let inventory = health["maker"]["inventory"].as_object()?;
    let amounts: Vec<String> = inventory
        .iter()
        .filter_map(|(symbol, amount)| Some(format!("{} {symbol}", amount.as_str()?)))
        .collect();
    (reported == executor).then(|| amounts.join(" and "))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        config,
        runtime::worker::Worker,
        storage::journal::{Record, private_write},
        tests::{postgres::Database, support},
        transport::rpc::now,
    };
    use alloy::{
        consensus::{SignableTransaction, TxEip1559},
        eips::Encodable2718,
        primitives::{TxKind, keccak256},
        signers::{SignerSync, local::Secp256k1Signer},
    };
    use std::sync::atomic::Ordering;

    const WALLET_FILES: [&str; 6] = [
        "maker/account.key",
        "maker/deployment.json",
        "maker/recovery-words.txt",
        "maker/wallet.json",
        "fee-account/wallet.sqlite3",
        "fee-account/wallet.sqlite3.lock",
    ];

    fn record(config: &Config) -> Record {
        Record {
            progress: None,
            digest: "digest".into(),
            state: "deferred".into(),
            deadline: now() + 900,
            nullifiers: vec!["nullifier".into()],
            request: Some(json!({"envelope": config.pool})),
            signed: None,
            hash: None,
            reason: None,
            remote: false,
            completed_at: None,
            operation: None,
            follow_up: None,
        }
    }

    /// Keys an environment of the release before X-Wing holds, and one of a maker of the
    /// operator's own, which stays.
    const EARLIER: &str = "SEAL_SUBMISSION_PRIVATE_KEY='old-submission'\nexport SEAL_FEE_VIEWING_PRIVATE_KEY = 'old-viewing'\nSEAL_FEE_VIEWING_SEED='old-viewing-seed'\nSEAL_MAKER_X25519_KEY='old-maker'\nSEAL_MAKER_SIGNING_KEY='own-maker'\n";

    /// A service's directory with data in every file, no seeds in its environment, and the keys of
    /// the release before X-Wing.
    fn instance(databases: Vec<(&'static str, Pool)>) -> (PathBuf, Instance) {
        let root = env::temp_dir().join(format!(
            "seal-reset-{}",
            hex::encode(&crypto::random_key()[..8])
        ));
        for directory in ["", "maker", "maker/proof-profiles", "fee-account"] {
            private_dir(&root.join(directory)).unwrap();
        }
        let config = support::config();
        private_write(
            &root.join(".env"),
            format!("# mine\nSEAL_QUOTE_KEY='kept'\nSEAL_FEE_SPEND_KEY='7'\nexport SEAL_SUBMISSION_SEED = 'stale'\n{EARLIER}").as_bytes(),
        )
        .unwrap();
        let mut raw = config.saved_value().unwrap();
        let fields = raw.as_object_mut().unwrap();
        fields.remove("feeViewingPublicKey");
        fields["submissionKey"] = json!("0x00");
        private_write(
            &root.join("config.json"),
            &serde_json::to_vec_pretty(&raw).unwrap(),
        )
        .unwrap();
        for file in WALLET_FILES {
            fs::write(root.join(file), file).unwrap();
        }
        fs::write(root.join("maker/proof-profiles/small"), "public").unwrap();
        let journal = root.join("journal.bin");
        for archive in ["journal.deployment-1.bak", "journal.unresumed-2.bak"] {
            fs::write(root.join(archive), archive).unwrap();
        }
        fs::write(root.join(".journal-3.tmp"), "torn").unwrap();
        for temporary in [
            ".env.setup-0123456789abcdef",
            "config.setup-0123456789abcdef",
        ] {
            fs::write(root.join(temporary), "secret").unwrap();
        }
        fs::write(root.join("config.setup-notes"), "kept").unwrap();
        fs::write(root.join("unrelated.bak"), "kept").unwrap();
        let fee_key = support::fee_key();
        let row = fee_key.ledger_row("quote", support::position(), "1000");
        let commitment = hex::encode(fee_key.row_commitment(&row).unwrap());
        let payload = row.to_string();
        journal::append_ledger(
            &journal::fee_ledger(&journal),
            config.chain_id,
            config.pool,
            &[(&commitment, &payload)],
        )
        .unwrap();
        let mut saved =
            Journal::load(journal.clone(), [9; 32], restart::identity(&config)).unwrap();
        let mut data = saved.data.clone();
        data.next_nonce = 7;
        data.nonce_repair = Some(json!({"nonce": 3, "hash": "0xrepair"}));
        data.budgets.insert("1".into(), "123".into());
        data.records.insert("request".into(), record(&config));
        data.fee_notes.insert(commitment, payload);
        saved.commit(data).unwrap();
        let keys = Keys::new().unwrap();
        let edited = with_public_keys(raw, &keys).unwrap();
        let (saved, selected) =
            standalone::select_saved(&root, config::policy::effective(&edited).unwrap()).unwrap();
        let instance = Instance {
            env_source: root.join(".env"),
            env_file: root.join(".env"),
            config_file: root.join("config.json"),
            edited,
            saved,
            selected,
            journal,
            journal_key: [9; 32],
            databases,
            keys,
        };
        (root, instance)
    }

    /// What `run` does once confirmed. `others` are sessions of the test itself.
    async fn reset(
        instance: &Instance,
        others: &[i32],
        reached: impl Fn(&str) -> Result<()>,
    ) -> Result<PathBuf> {
        let mut databases = open(&instance.databases).await?;
        let mut held = Vec::new();
        for database in &mut databases {
            database.own.extend(others);
        }
        for database in &databases {
            held.push(
                settled(database, &instance.saved)
                    .await
                    .map_err(|reasons| anyhow::anyhow!("{}", reasons.join("\n")))?,
            );
        }
        let result = instance.execute(&held, reached).await;
        if result.is_err() {
            // As the process ending closes its connections.
            for database in &databases {
                database.client.batch_execute("ROLLBACK").await.unwrap();
            }
        }
        result
    }

    /// `hold`, once the sessions earlier steps closed are gone.
    async fn settled<'a>(
        database: &'a super::Database,
        config: &Config,
    ) -> std::result::Result<Held<'a>, Vec<String>> {
        for _ in 0..50 {
            match hold(database, config).await.unwrap() {
                Err(reasons) if reasons.iter().any(|reason| reason.contains("is connected")) => {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
                result => return result,
            }
        }
        hold(database, config).await.unwrap()
    }

    async fn pid(client: &tokio_postgres::Client) -> i32 {
        let row = client.query_one("SELECT pg_backend_pid()", &[]).await;
        row.unwrap().get(0)
    }

    /// Every file below `root` with its bytes.
    fn snapshot(root: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
        let mut found = BTreeMap::new();
        for path in entries(root).unwrap() {
            if path.is_dir() {
                found.extend(snapshot(&path));
            } else {
                found.insert(path.clone(), fs::read(&path).unwrap());
            }
        }
        found
    }

    fn assert_private(path: &Path) {
        let mode = fs::metadata(path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, if path.is_dir() { 0o700 } else { 0o600 }, "{path:?}");
        if path.is_dir() {
            entries(path)
                .unwrap()
                .iter()
                .for_each(|p| assert_private(p));
        }
    }

    /// The directory after a reset: nothing left, the previous files in the backup, and an
    /// environment and configuration a worker accepts.
    fn assert_reset(root: &Path, backup: &Path, before: &BTreeMap<PathBuf, Vec<u8>>) {
        assert!(!pending(&root.join("journal.bin")));
        let original = |name: &str| before[&root.join(name)].clone();
        assert_eq!(
            fs::read(backup.join("private.env")).unwrap(),
            original(".env")
        );
        assert_eq!(
            fs::read(backup.join("config.json")).unwrap(),
            original("config.json")
        );
        for file in ["journal.bin", "fee-notes.jsonl"] {
            assert_eq!(fs::read(backup.join(file)).unwrap(), original(file));
        }
        for temporary in [
            ".env.setup-0123456789abcdef",
            "config.setup-0123456789abcdef",
        ] {
            assert!(!root.join(temporary).exists(), "{temporary}");
        }
        assert!(root.join("config.setup-notes").exists());
        for file in WALLET_FILES {
            assert!(!root.join(file).exists(), "{file}");
            assert_eq!(fs::read(backup.join(file)).unwrap(), original(file));
        }
        for archive in ["journal.deployment-1.bak", "journal.unresumed-2.bak"] {
            assert!(!root.join(archive).exists());
            assert!(backup.join("journals").join(archive).exists());
        }
        assert!(root.join("maker/proof-profiles/small").exists());
        assert!(root.join("unrelated.bak").exists());
        assert!(!root.join("fee-notes.jsonl").exists());
        assert!(!root.join(".journal-3.tmp").exists());
        assert_private(backup);
        assert_private(&root.join(".env"));
        assert_private(&root.join("config.json"));

        let text = fs::read_to_string(root.join(".env")).unwrap();
        assert!(text.contains("# mine\nSEAL_QUOTE_KEY='kept'\n") && !text.contains("stale"));
        let values = standalone::private_env(&root.join(".env")).unwrap();
        assert_ne!(values["SEAL_FEE_SPEND_KEY"], "7");
        // What this release does not read is only in the backup; a key it does not know stays.
        let previous = standalone::private_env(&backup.join("private.env")).unwrap();
        for key in SUPERSEDED {
            assert!(
                !values.contains_key(key) && previous.contains_key(key),
                "{key}"
            );
        }
        assert!(!text.contains("old-"));
        assert_eq!(values["SEAL_MAKER_SIGNING_KEY"], "own-maker");
        let config = Config::parse(
            config::policy::effective(
                &serde_json::from_slice(&fs::read(root.join("config.json")).unwrap()).unwrap(),
            )
            .unwrap(),
        )
        .unwrap();
        config.validate().unwrap();
        let seed = |name: &str| crypto::fixed::<32>(&values[name]).unwrap();
        Worker {
            fee_key: crate::domain::stark::FeeKey::parse(&values["SEAL_FEE_SPEND_KEY"]).unwrap(),
            submission_key: crypto::SubmissionKeys::new(&seed("SEAL_SUBMISSION_SEED")),
            signer: None,
            rpc: Rpc::at("http://127.0.0.1:1".into()).unwrap(),
            db: db::lazy_pool("postgresql://t:t@127.0.0.1:1/t?sslmode=require").unwrap(),
            quote_key: [7; 32],
            config: config.clone(),
        }
        .validate_keys()
        .unwrap();
        let journal = Journal::open(
            root.join("journal.bin"),
            [9; 32],
            &restart::identity(&config),
        )
        .unwrap()
        .unwrap();
        assert!(journal.data.records.is_empty() && journal.data.fee_notes.is_empty());
        assert_eq!(journal.data.next_nonce, 7);
        assert_eq!(
            journal.data.nonce_repair,
            Some(json!({"nonce": 3, "hash": "0xrepair"}))
        );
        assert_eq!(journal.data.budgets["1"], "123");
    }

    #[test]
    fn every_schema_a_migration_creates_is_dropped_or_kept() {
        let mut migrations = String::new();
        for path in entries(&Path::new(env!("CARGO_MANIFEST_DIR")).join("migrations")).unwrap() {
            migrations.push_str(&fs::read_to_string(path).unwrap());
        }
        let created: BTreeSet<&str> = migrations
            .split("CREATE SCHEMA IF NOT EXISTS ")
            .skip(1)
            .filter_map(|rest| rest.split(';').next())
            .collect();
        // `seal_relayer` and `seal_rfq` are earlier releases': dropped,
        // and created by no migration now.
        let listed: BTreeSet<&str> = DROPPED
            .into_iter()
            .filter(|schema| !["seal_relayer", "seal_rfq"].contains(schema))
            .chain(KEPT)
            .collect();
        assert_eq!(created, listed);
    }

    #[test]
    fn only_the_pool_address_confirms() {
        let config = support::config();
        for yes in [config.pool.to_string(), format!("  {:#x}\n", config.pool)] {
            assert!(confirms(&yes, &config));
        }
        for no in ["", "yes", &config.executor.to_string()] {
            assert!(!confirms(no, &config));
        }
    }

    #[tokio::test]
    async fn an_interrupted_reset_is_finished_by_the_next() {
        for stop in [
            "marker",
            "settings backed up",
            "environment",
            "configuration",
            "wallets",
            "journal",
        ] {
            let (root, first) = instance(Vec::new());
            let before = snapshot(&root);
            let crash = |step: &str| {
                ensure!(step != stop, "crash");
                Ok(())
            };
            assert!(reset(&first, &[], crash).await.is_err(), "{stop}");
            assert!(pending(&first.journal), "{stop}");
            // Other keys, as another process makes.
            let mut second = first;
            second.keys = Keys::new().unwrap();
            second.edited = with_public_keys(second.edited, &second.keys).unwrap();
            let backup = reset(&second, &[], |_| Ok(())).await.unwrap();
            assert_reset(&root, &backup, &before);
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[tokio::test]
    async fn keys_of_the_release_before_x_wing_stay_only_in_the_backup() {
        let (root, instance) = instance(Vec::new());
        let before = snapshot(&root);
        let backup = reset(&instance, &[], |_| Ok(())).await.unwrap();
        assert_reset(&root, &backup, &before);
        let active = fs::read_to_string(root.join(".env")).unwrap();
        let previous = fs::read_to_string(backup.join("private.env")).unwrap();
        for (key, value) in [
            ("SEAL_SUBMISSION_PRIVATE_KEY", "old-submission"),
            ("SEAL_FEE_VIEWING_PRIVATE_KEY", "old-viewing"),
            ("SEAL_FEE_VIEWING_SEED", "old-viewing-seed"),
            ("SEAL_MAKER_X25519_KEY", "old-maker"),
        ] {
            assert!(!active.contains(key) && !active.contains(value), "{key}");
            assert!(previous.contains(key) && previous.contains(value), "{key}");
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn the_report_changes_nothing_and_holds_no_secret() {
        let (root, instance) = instance(Vec::new());
        let before = snapshot(&root);
        let journal = instance.open_journal().unwrap();
        let lines = instance
            .report(journal.as_ref(), &[])
            .await
            .unwrap()
            .join("\n");
        assert_eq!(snapshot(&root), before);
        assert!(lines.contains("Journal: 1 requests, 1 fee notes."));
        assert!(lines.contains("Fee ledger: 1 fee notes."));
        assert!(lines.contains("Fee notes: 1 in all"));
        assert!(lines.contains("state: 4 files"));
        assert!(lines.contains("wallet: 2 files"));
        assert!(lines.contains("Removed from the private environment: SEAL_SUBMISSION_PRIVATE_KEY, SEAL_FEE_VIEWING_PRIVATE_KEY, SEAL_FEE_VIEWING_SEED, SEAL_MAKER_X25519_KEY, which this version does not read."));
        assert!(!lines.contains("old-") && !lines.contains("own-maker"));
        for (_, secret) in &instance.keys.env {
            assert!(!lines.contains(&**secret));
        }
        let notes = &journal.unwrap().data.fee_notes;
        for payload in notes.values() {
            assert!(!lines.contains(payload));
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn unfinished_batch_blocks_reset_and_deployment_change() {
        let (root, instance) = instance(Vec::new());
        let mut journal = instance.open_journal().unwrap().unwrap();
        let mut data = journal.data.clone();
        data.nonce_repair = None;
        data.records.clear();
        journal.commit(data.clone()).unwrap();
        assert!(
            instance
                .refusals(Some(&journal), &[])
                .await
                .unwrap()
                .is_empty()
        );

        // A receipt can precede completion of slot and fee-note accounting.
        for batch in [
            json!({"raw":"private", "previousRaw":["replacement"]}),
            json!({"mined":{"hash":"not-for-the-report"}}),
        ] {
            data.batch = Some(batch);
            journal.commit(data.clone()).unwrap();
            let before = snapshot(&root);
            let reasons = instance.refusals(Some(&journal), &[]).await.unwrap();
            assert_eq!(reasons.len(), 1);
            assert!(reasons[0].contains("batch"));
            assert!(!reasons[0].contains("private") && !reasons[0].contains("not-for-the-report"));

            let mut target = data.clone();
            assert!(
                journal
                    .change_deployment(target.clone(), "other".into())
                    .is_err()
            );
            target.batch = None;
            assert!(journal.change_deployment(target, "other".into()).is_err());
            assert_eq!(snapshot(&root), before);
        }
        data.batch = None;
        journal.commit(data).unwrap();
        assert!(
            instance
                .refusals(Some(&journal), &[])
                .await
                .unwrap()
                .is_empty()
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn pending_consolidations_keep_their_original_deployment() {
        let (root, instance) = instance(Vec::new());
        let mut journal = instance.open_journal().unwrap().unwrap();
        let mut data = journal.data.clone();
        data.nonce_repair = None;
        for (state, pending) in [
            ("waiting", true),
            ("broadcast", true),
            ("confirmed", false),
            ("failed", false),
            ("unconfirmed", false),
        ] {
            let record = data.records.get_mut("request").unwrap();
            record.completed_at = Some(now());
            record.follow_up = Some(json!({"state": state}));
            journal.commit(data.clone()).unwrap();
            let reasons = instance.refusals(Some(&journal), &[]).await.unwrap();
            assert_eq!(!reasons.is_empty(), pending, "{state}");
            assert_eq!(journal.data.needs_original_deployment(), pending, "{state}");
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn a_signed_transaction_that_is_not_final_is_named() {
        let (root, instance) = instance(Vec::new());
        let (rpc, chain, server) = support::mock().await;
        let signer = Secp256k1Signer::random();
        let mut config = instance.saved.clone();
        config.executor = signer.address();
        let tx = TxEip1559 {
            chain_id: config.chain_id,
            nonce: 6,
            gas_limit: 100000,
            to: TxKind::Call(config.pool),
            ..Default::default()
        };
        let signature = signer.sign_hash_sync(&tx.signature_hash()).unwrap();
        let raw = tx.into_signed(signature).encoded_2718();
        let hash = format!("{:#x}", keccak256(&raw));
        let mut journal = instance.open_journal().unwrap().unwrap();
        let mut data = journal.data.clone();
        let mut signed = record(&config);
        // Completed, as a transaction that may still be included after a rejection is.
        signed.completed_at = Some(now());
        signed.hash = Some(hash.clone());
        signed.signed = Some(json!({"raw": format!("0x{}", hex::encode(raw))}));
        data.records.insert("signed".into(), signed);
        data.nonce_repair = Some(json!({"nonce": 3, "hash": "0xrepair"}));
        journal.commit(data).unwrap();
        let found = unfinalized(&rpc, &config, &journal).await.unwrap();
        assert_eq!(found.len(), 2);
        assert!(found[0].contains(&hash) && found[1].contains("0xrepair"));
        chain.confirmed.store(true, Ordering::SeqCst);
        chain.latest_nonce.store(7, Ordering::SeqCst);
        *chain.finalized_nonce.lock().unwrap() = Some(7);
        let found = unfinalized(&rpc, &config, &journal).await.unwrap();
        assert!(found.iter().all(|line| !line.contains("0xrepair")));
        *chain.finalized_nonce.lock().unwrap() = None;
        let found = unfinalized(&rpc, &config, &journal).await.unwrap();
        assert!(found.iter().all(|line| !line.contains(&hash)), "{found:?}");
        server.abort();
        fs::remove_dir_all(root).unwrap();
    }

    async fn migrate(client: &tokio_postgres::Client) {
        client
            .batch_execute(include_str!("../../migrations/015_rescue_ledger.sql"))
            .await
            .unwrap();
        migrate_dropped(client).await;
        client.batch_execute(EARLIER_QUEUE).await.unwrap();
    }

    /// What the split queue of an earlier release leaves in a database: its schema, with request
    /// data and fee notes, and grants to its roles there and on the intent book.
    const EARLIER_QUEUE: &str = "
        DO $$ BEGIN
          IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='seal_relay_api') THEN
            CREATE ROLE seal_relay_api;
          END IF;
        END $$;
        CREATE SCHEMA IF NOT EXISTS seal_relayer;
        CREATE TABLE IF NOT EXISTS seal_relayer.jobs(id bytea PRIMARY KEY, envelope jsonb);
        CREATE TABLE IF NOT EXISTS seal_relayer.fee_notes(commitment bytea PRIMARY KEY, envelope jsonb);
        GRANT USAGE ON SCHEMA seal_relayer, seal_book TO seal_relay_api;
        GRANT SELECT ON seal_relayer.jobs TO seal_relay_api;
        GRANT EXECUTE ON FUNCTION seal_book.prune() TO seal_relay_api;";

    /// What `make run` applies, to the dropped schemas.
    async fn migrate_dropped(client: &tokio_postgres::Client) {
        for sql in [
            crate::storage::delivery::SCHEMA,
            crate::storage::book::SCHEMA,
            crate::storage::backup::SCHEMA,
            // A reset also drops the unused RFQ directory.
            "CREATE SCHEMA IF NOT EXISTS seal_rfq;
             CREATE TABLE IF NOT EXISTS seal_rfq.listings(chain_id bigint, adapter bytea, maker bytea,
               listing jsonb, expires_at bigint, sequence bigint);",
            crate::storage::deposit_addresses::SCHEMA,
            include_str!("../../migrations/005_deferred.sql"),
            include_str!("../../migrations/013_lane_reservations.sql"),
            include_str!("../../migrations/040_batch.sql"),
            include_str!("../../migrations/041_dispenser.sql"),
        ] {
            client.batch_execute(sql).await.unwrap();
        }
    }

    /// One row in every table of every schema, and in schemas that are not the service's.
    async fn populate(client: &tokio_postgres::Client, config: &Config) {
        client
            .batch_execute(
                "INSERT INTO seal_relayer.jobs VALUES(decode(repeat('01',32),'hex'),'{}');
                 INSERT INTO seal_relayer.fee_notes VALUES(decode(repeat('04',32),'hex'),'{}');
                 INSERT INTO seal_delivery.memos(memo_hash,memo,stored_at,expires_at)
                   VALUES(decode(repeat('0a',32),'hex'),decode('02'||repeat('00',1501),'hex'),1,1);
                 UPDATE seal_delivery.state SET max_bytes=77;
                 INSERT INTO seal_dispenser.inventories VALUES(decode(repeat('01',20),'hex'),decode(repeat('02',32),'hex'));
                 INSERT INTO seal_dispenser.payments(pool,commitment,nullifier,expires,refund_after)
                   VALUES(decode(repeat('01',20),'hex'),decode(repeat('03',32),'hex'),decode(repeat('04',32),'hex'),1,2);
                 INSERT INTO seal_book.intents(id,chain_id,adapter,intent,expires_at)
                   VALUES(decode(repeat('0b',32),'hex'),1,decode(repeat('02',20),'hex'),'{}',1);
                 INSERT INTO seal_book.reservations VALUES(1,decode(repeat('02',20),'hex'),decode(repeat('0c',32),'hex'),decode(repeat('0b',32),'hex'));
                 INSERT INTO seal_backup.copies(id,token) VALUES(decode(repeat('0d',32),'hex'),decode(repeat('0e',32),'hex')) ON CONFLICT DO NOTHING;
                 INSERT INTO seal_backup.stamps VALUES(decode(repeat('0f',32),'hex'),1) ON CONFLICT DO NOTHING;
                 UPDATE seal_backup.state SET max_bytes=88;
                 INSERT INTO seal_rfq.listings VALUES(1,decode(repeat('02',20),'hex'),decode(repeat('10',20),'hex'),'{}',1,1);
                 INSERT INTO seal_deposit_addresses.watched(chain_id,factory,address,terms,state,expires_at,next_check_at)
                   VALUES(1,decode(repeat('02',20),'hex'),decode(repeat('11',20),'hex'),'{}','watching',1,1);
                 INSERT INTO seal_batch.slots(id,chain_id,pool,executor,status,record,proof,memo,updated_at)
                   VALUES(repeat('17',32),1,'p','e','settled','{}','','',1);
                 INSERT INTO seal_batch.locks VALUES('k',repeat('17',32));
                 INSERT INTO seal_batch.gas VALUES(1,'local',1,'100');
                 INSERT INTO seal_batch.batches VALUES('b',1,'p','e',false,'{}',1);
                 INSERT INTO seal_deposit_addresses.sponsored(chain_id,adapter,owner,nonce,id,submission,fee,state,deadline,next_check_at,created_at)
                   VALUES(1,decode(repeat('02',20),'hex'),decode(repeat('13',20),'hex'),'1',decode(repeat('14',32),'hex'),'{}','1','queued',1,1,1);
                 CREATE TABLE IF NOT EXISTS seal_book.of_an_earlier_release(v int); INSERT INTO seal_book.of_an_earlier_release VALUES(1);
                 INSERT INTO seal_rescue.spend VALUES(1,'0x'||repeat('02',20),1,'*',6);
                 CREATE SCHEMA IF NOT EXISTS other; CREATE TABLE IF NOT EXISTS other.notes(v int); INSERT INTO other.notes VALUES(1);
                 CREATE SCHEMA IF NOT EXISTS seal_other; CREATE TABLE IF NOT EXISTS seal_other.notes(v int); INSERT INTO seal_other.notes VALUES(1);
                 CREATE TABLE IF NOT EXISTS public.jobs(v int); INSERT INTO public.jobs VALUES(1);",
            )
            .await
            .unwrap();
        client
            .execute(
                "INSERT INTO seal_deferred.intents(id,chain_id,pool,executor,deadline,envelope,reason)
                 VALUES(repeat('14',32),1,$1,$2,9999999999,'{}','x')",
                &[&config.pool.to_string(), &config.executor.to_string()],
            )
            .await
            .unwrap();
        client
            .execute(
                "INSERT INTO seal_lanes.reservations(key,chain_id,pool,lane,record,expires_at)
                 VALUES(repeat('15',32),1,$1,$2,'r',9999999999)",
                &[
                    &config.pool.to_string(),
                    &config.executor.to_string().to_lowercase(),
                ],
            )
            .await
            .unwrap();
    }

    async fn rows(client: &tokio_postgres::Client, table: &str) -> i64 {
        client
            .query_one(&format!("SELECT count(*) FROM {table}"), &[])
            .await
            .unwrap()
            .get(0)
    }

    #[test]
    fn the_makers_inventory_is_read_from_its_own_services_health() {
        let executor = Address::repeat_byte(7);
        let health = json!({
            "executor": {"address": executor},
            "maker": {"state": "quoting", "inventory": {"USDC": "10000.0", "USDT": "9000.0"}},
        });
        assert_eq!(
            inventory_text(&health, executor).as_deref(),
            Some("10000.0 USDC and 9000.0 USDT")
        );
        assert_eq!(inventory_text(&health, Address::repeat_byte(8)), None);
        assert_eq!(
            inventory_text(
                &json!({"executor": {"address": executor}, "maker": null}),
                executor
            ),
            None
        );
    }

    #[test]
    #[ignore = "Creates a PostgreSQL cluster in a temporary directory; needs PostgreSQL installed"]
    fn postgres_of_a_running_service_is_not_stopped() {
        let root = std::env::temp_dir().join(format!(
            "seal-reset-pg-{}",
            hex::encode(&crypto::random_key()[..6])
        ));
        let cluster = || postgres::Cluster::at(&root).unwrap();
        cluster().initialize().unwrap();
        assert!(start_stopped(cluster(), true).is_err() && !cluster().running());
        cluster().start().unwrap();
        for held_elsewhere in [true, false] {
            assert!(start_stopped(cluster(), held_elsewhere).unwrap().is_none());
            assert!(cluster().running());
        }
        cluster().stop();
        let started = start_stopped(cluster(), false).unwrap();
        assert!(started.is_some() && cluster().running());
        drop(started);
        assert!(!cluster().running());
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    #[ignore = "Starts a disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
    async fn postgres_every_listed_table_is_emptied_and_nothing_else() {
        let database = Database::start();
        let client = database.pool().get().await.unwrap();
        let own = [pid(&client).await];
        migrate(&client).await;
        for stop in [
            "",
            "journal",
            "SEAL_DATABASE_URL dropped",
            "SEAL_DATABASE_URL",
        ] {
            let (root, first) = instance(vec![("SEAL_DATABASE_URL", database.pool())]);
            populate(&client, &first.saved).await;
            let full = census(&client).await.unwrap();
            assert!(full.len() > 15);
            for (table, count) in &full {
                assert!(*count > 0, "{table} has no row to drop");
            }
            let before = snapshot(&root);
            let journal = first.open_journal().unwrap();
            let opened = open(&first.databases).await.unwrap();
            let lines = first
                .report(journal.as_ref(), &opened)
                .await
                .unwrap()
                .join("\n");
            drop(opened);
            assert!(lines.contains("encrypted account backups"));
            assert!(
                !full
                    .iter()
                    .any(|(table, _)| table.starts_with("seal_backup."))
            );
            assert_eq!(census(&client).await.unwrap(), full);
            assert_eq!(snapshot(&root), before);
            drop(journal);
            let run = reset(&first, &own, |step| {
                ensure!(step != stop, "crash");
                Ok(())
            })
            .await;
            let backup = match run {
                Ok(backup) => backup,
                Err(_) => {
                    assert!(pending(&first.journal) && !stop.is_empty());
                    if stop == "journal" {
                        assert_eq!(census(&client).await.unwrap(), full);
                    }
                    reset(&first, &own, |_| Ok(())).await.unwrap()
                }
            };
            assert_reset(&root, &backup, &before);
            // Only the delivery storage limit is left of the dropped schemas.
            for (table, count) in census(&client).await.unwrap() {
                let expected = i64::from(table.ends_with(".state"));
                assert_eq!(count, expected, "{table}");
            }
            for (table, limit) in [("seal_delivery", 77i64), ("seal_backup", 88)] {
                let kept: i64 = client
                    .query_one(&format!("SELECT max_bytes FROM {table}.state"), &[])
                    .await
                    .unwrap()
                    .get(0);
                assert_eq!(kept, limit);
            }
            assert!(
                !db::table_exists(&client, "seal_relayer", "jobs")
                    .await
                    .unwrap()
            );
            for table in [
                "seal_rescue.spend",
                "seal_backup.stamps",
                "seal_backup.copies",
                "other.notes",
                "seal_other.notes",
                "public.jobs",
            ] {
                assert!(rows(&client, table).await > 0, "{table}");
            }
            client
                .batch_execute("DELETE FROM seal_rescue.spend")
                .await
                .unwrap();
            // The next start's migrations, twice as restarts do; the service then reads and writes.
            migrate_dropped(&client).await;
            migrate_dropped(&client).await;
            let store = crate::storage::delivery::Store {
                pool: database.pool(),
            };
            assert!(store.current().await.unwrap());
            // The next round starts from a database an earlier release used again.
            client.batch_execute(EARLIER_QUEUE).await.unwrap();
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[tokio::test]
    #[ignore = "Starts a disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
    async fn postgres_refuses_a_role_that_cannot_and_work_that_would_be_lost() {
        let database = Database::start();
        let client = database.pool().get().await.unwrap();
        let config = support::config();
        let own = [pid(&client).await];
        // Nothing here yet, as on a first start.
        assert!(refusals(&client, &config, &own).await.unwrap().is_empty());
        migrate(&client).await;
        assert!(refusals(&client, &config, &own).await.unwrap().is_empty());
        let found = refusals(&client, &config, &[]).await.unwrap().join("\n");
        assert!(found.contains("role seal_test_admin") && found.contains(&own[0].to_string()));
        client
            .batch_execute("CREATE ROLE plain; GRANT SELECT ON seal_delivery.memos TO plain")
            .await
            .unwrap();
        let found = refusals(&client, &config, &own).await.unwrap().join("\n");
        assert!(found.contains("plain on seal_delivery.memos"), "{found}");
        client
            .batch_execute("REVOKE ALL ON seal_delivery.memos FROM plain; SET ROLE plain")
            .await
            .unwrap();
        let found = refusals(&client, &config, &own).await.unwrap().join("\n");
        for schema in DROPPED {
            assert!(found.contains(schema), "{schema}");
        }
        assert!(found.contains("may not create"));
        client.batch_execute("RESET ROLE").await.unwrap();
        client
            .batch_execute(
                "INSERT INTO seal_deferred.intents(id,chain_id,pool,executor,deadline,envelope,reason)
                   VALUES(repeat('14',32),1,'p','0xAnother',9999999999,'{}','x');
                 INSERT INTO seal_lanes.reservations(key,chain_id,pool,lane,record,expires_at)
                   VALUES(repeat('15',32),1,'p','0xlane','r',9999999999);
                 INSERT INTO seal_batch.slots(id,chain_id,pool,executor,status,record,proof,memo,updated_at)
                   VALUES(repeat('16',32),1,'p','0xBatcher','queued','{}','','',1)",
            )
            .await
            .unwrap();
        let found = refusals(&client, &config, &own).await.unwrap().join("\n");
        for named in ["0xanother", "0xlane", "0xbatcher"] {
            assert!(found.contains(named), "{named}");
        }
        // Expired work of another executor is no reason to refuse.
        client
            .batch_execute(
                "UPDATE seal_deferred.intents SET deadline=1; UPDATE seal_lanes.reservations SET expires_at=1;
                 UPDATE seal_batch.slots SET status='settled'",
            )
            .await
            .unwrap();
        assert!(refusals(&client, &config, &own).await.unwrap().is_empty());
    }

    #[tokio::test]
    #[ignore = "Starts a disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
    async fn postgres_batch_recovery_must_end_before_reset() {
        let database = Database::start();
        let client = database.pool().get().await.unwrap();
        let own = [pid(&client).await];
        let config = support::config();
        migrate(&client).await;
        client.execute(
            "INSERT INTO seal_batch.slots(id,chain_id,pool,executor,status,record,proof,memo,updated_at)
             VALUES(repeat('16',32),1,'p',$1,'queued','{}','','',1)",
            &[&config.executor.to_string()],
        ).await.unwrap();
        for state in ["queued", "aggregating", "settling", "released"] {
            client.execute(
                "UPDATE seal_batch.slots SET status=$1,record=jsonb_build_object('certified',true)",
                &[&state],
            ).await.unwrap();
            assert!(
                !refusals(&client, &config, &own).await.unwrap().is_empty(),
                "{state}"
            );
        }
        client
            .batch_execute("UPDATE seal_batch.slots SET record='{}'")
            .await
            .unwrap();
        assert!(refusals(&client, &config, &own).await.unwrap().is_empty());
        // Finishing the last slot and marking the batch done are separate writes.
        client
            .batch_execute("INSERT INTO seal_batch.batches VALUES('b',1,'p','other',true,'{}',1)")
            .await
            .unwrap();
        assert!(!refusals(&client, &config, &own).await.unwrap().is_empty());
        client
            .batch_execute("UPDATE seal_batch.batches SET open=false")
            .await
            .unwrap();
        assert!(refusals(&client, &config, &own).await.unwrap().is_empty());
    }

    /// Held before anything changes: what appears after the first checks is found with the data
    /// locked, and a database that refuses keeps everything.
    #[tokio::test]
    #[ignore = "Starts a disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
    async fn postgres_drops_nothing_outside() {
        let database = Database::start();
        let client = database.pool().get().await.unwrap();
        let own = [pid(&client).await];
        migrate(&client).await;
        let (root, instance) = instance(vec![("SEAL_DATABASE_URL", database.pool())]);
        populate(&client, &instance.saved).await;
        let full = census(&client).await.unwrap();
        let before = snapshot(&root);
        let notes = "other.notes";
        for (add, undo, named) in [
            (
                "CREATE VIEW other.copies AS SELECT * FROM seal_delivery.memos",
                "DROP VIEW other.copies",
                "relation other.copies",
            ),
            (
                "ALTER TABLE other.notes ADD hash bytea REFERENCES seal_delivery.memos(memo_hash)",
                "ALTER TABLE other.notes DROP hash",
                "constraint notes_hash_fkey of other.notes",
            ),
            (
                "ALTER TABLE other.notes ADD job bytea REFERENCES seal_relayer.jobs(id)",
                "ALTER TABLE other.notes DROP job",
                "constraint notes_job_fkey of other.notes",
            ),
            (
                "ALTER TABLE other.notes ADD stamp seal_book.intents",
                "ALTER TABLE other.notes DROP stamp",
                "column other.notes.stamp",
            ),
            (
                "CREATE PUBLICATION p FOR TABLE seal_book.intents",
                "DROP PUBLICATION p",
                "of publication p",
            ),
            (
                "CREATE FUNCTION seal_book.f(point,int) RETURNS bool LANGUAGE SQL AS 'SELECT true';
                 CREATE OPERATOR other.@@@ (FUNCTION=seal_book.f, LEFTARG=point, RIGHTARG=int)",
                "DROP OPERATOR other.@@@ (point,int); DROP FUNCTION seal_book.f",
                "operator @@@",
            ),
            (
                "CREATE FUNCTION seal_book.f(point) RETURNS int LANGUAGE SQL AS 'SELECT 1';
                 CREATE CAST (point AS int) WITH FUNCTION seal_book.f(point)",
                "DROP CAST (point AS int); DROP FUNCTION seal_book.f",
                "cast from point to integer",
            ),
            (
                "ALTER DEFAULT PRIVILEGES IN SCHEMA seal_book GRANT SELECT ON TABLES TO PUBLIC",
                "ALTER DEFAULT PRIVILEGES IN SCHEMA seal_book REVOKE SELECT ON TABLES FROM PUBLIC",
                "default privileges r in seal_book",
            ),
            (
                "CREATE RULE copied AS ON INSERT TO other.notes DO ALSO INSERT INTO seal_book.intents DEFAULT VALUES",
                "DROP RULE copied ON other.notes",
                "rule copied of other.notes",
            ),
            (
                "CREATE FUNCTION seal_book.f() RETURNS event_trigger LANGUAGE plpgsql AS 'BEGIN END';
                 CREATE EVENT TRIGGER watched ON ddl_command_start WHEN TAG IN ('CREATE COLLATION') EXECUTE FUNCTION seal_book.f()",
                "DROP EVENT TRIGGER watched; DROP FUNCTION seal_book.f",
                "event trigger watched",
            ),
            (
                "CREATE FUNCTION seal_book.f(int) RETURNS bool LANGUAGE SQL AS 'SELECT true';
                 CREATE DOMAIN other.dom AS int CONSTRAINT checked CHECK (seal_book.f(VALUE))",
                "DROP DOMAIN other.dom; DROP FUNCTION seal_book.f",
                "constraint checked of domain",
            ),
        ] {
            client.batch_execute(add).await.unwrap();
            let error = reset(&instance, &own, |_| Ok(())).await.unwrap_err();
            assert!(error.to_string().contains(named), "{error}");
            assert_eq!(census(&client).await.unwrap(), full, "{named}");
            assert_eq!(snapshot(&root), before, "{named}");
            client.batch_execute(undo).await.unwrap();
            assert!(rows(&client, notes).await > 0);
        }
        // A session that only waits is enough: another lane's work may be all it holds.
        let other = database.pool().get().await.unwrap();
        let opened = open(&instance.databases).await.unwrap();
        let reasons = hold(&opened[0], &instance.saved).await.unwrap();
        assert!(reasons.err().unwrap().join("\n").contains("is connected"));
        drop((other, opened));
        let backup = reset(&instance, &own, |_| Ok(())).await.unwrap();
        assert_reset(&root, &backup, &before);
        // A database without storage limits, whose migrations would commit on their own.
        for (schema, _) in LIMITED {
            client
                .batch_execute(&format!("DROP SCHEMA {schema} CASCADE"))
                .await
                .unwrap();
        }
        client
            .batch_execute("CREATE SCHEMA seal_rfq; CREATE TABLE seal_rfq.listings()")
            .await
            .unwrap();
        reset(&instance, &own, |_| Ok(())).await.unwrap();
        assert!(
            !db::table_exists(&client, "seal_rfq", "listings")
                .await
                .unwrap()
        );
        fs::remove_dir_all(root).unwrap();
    }

    /// What commits while the reset waits for a lock, in a database whose transactions would
    /// otherwise keep the snapshot they took before it.
    #[tokio::test]
    #[ignore = "Starts a disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
    async fn postgres_is_read_again_once_a_lock_was_awaited() {
        let database = Database::start();
        let client = database.pool().get().await.unwrap();
        migrate(&client).await;
        client
            .batch_execute("SET default_transaction_isolation='repeatable read'")
            .await
            .unwrap();
        let config = support::config();
        let worker = database.pool().get().await.unwrap();
        let watch = database.pool().get().await.unwrap();
        let own = [pid(&client).await, pid(&worker).await, pid(&watch).await];
        for (work, connects, named) in [
            (
                "BEGIN; LOCK TABLE seal_delivery.memos IN ACCESS SHARE MODE",
                true,
                "is connected",
            ),
            (
                "BEGIN; INSERT INTO seal_batch.batches VALUES('b',1,'p','e',true,'{}',1)",
                false,
                "unfinished batch",
            ),
        ] {
            worker.batch_execute(work).await.unwrap();
            let commits = async {
                let blocked = "SELECT count(*) FROM pg_locks WHERE NOT granted";
                while watch
                    .query_one(blocked, &[])
                    .await
                    .unwrap()
                    .get::<_, i64>(0)
                    == 0
                {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                let other = match connects {
                    true => Some(database.pool().get().await.unwrap()),
                    false => None,
                };
                worker.batch_execute("COMMIT").await.unwrap();
                other
            };
            let (dropped, _other) = tokio::join!(drop_data(&client, &config, &own), commits);
            let (_, reasons) = dropped.unwrap();
            assert_eq!(reasons.len(), 1, "{reasons:?}");
            assert!(reasons[0].contains(named), "{reasons:?}");
            client.batch_execute("ROLLBACK").await.unwrap();
        }
    }

    #[tokio::test]
    #[ignore = "Starts a disposable loopback PostgreSQL; set SEAL_TEST_PG_BIN"]
    async fn postgres_named_twice_is_one_database_of_one_role() {
        let database = Database::start();
        let client = database.pool().get().await.unwrap();
        client
            .batch_execute("CREATE ROLE other LOGIN SUPERUSER PASSWORD 'other'")
            .await
            .unwrap();
        let names = ["SEAL_DATABASE_URL", "SEAL_TRANSFER_DATABASE_URL"];
        let opened = open(&names.map(|name| (name, database.pool())))
            .await
            .unwrap();
        assert_eq!((opened.len(), opened[0].own.len()), (1, 2));
        assert_eq!(opened[0].name, "SEAL_DATABASE_URL");
        let (_, rest) = database.url.split_once('@').unwrap();
        let other = db::pool_with_ca(
            &format!("postgresql://other:other@{rest}"),
            Some(&database.root.join("server.crt")),
        )
        .unwrap();
        let error = open(&[(names[0], database.pool()), (names[1], other)])
            .await
            .err()
            .unwrap();
        assert!(format!("{error:#}").contains("under different roles"));
    }

    #[test]
    fn every_database_is_reset() {
        let url = |name: &str| format!("postgresql://u:p@{name}/d?sslmode=require");
        let found = |set: &[&str]| {
            databases(|name| {
                set.contains(&name)
                    .then(|| url(&name.to_lowercase().replace('_', "-")))
            })
            .map(|found| found.iter().map(|(name, _)| *name).collect::<Vec<_>>())
        };
        let all = ["SEAL_DATABASE_URL", "SEAL_TRANSFER_DATABASE_URL"];
        assert_eq!(found(&all).unwrap(), all);
        let same = databases(|name| all.contains(&name).then(|| url("one"))).unwrap();
        assert_eq!(same.len(), 1);
        let pooled = databases(|name| all.contains(&name).then(|| url("db-pooler.example")));
        assert!(format!("{:#}", pooled.err().unwrap()).contains("transaction pooler"));
    }

    #[test]
    fn what_cannot_be_replaced_or_moved_is_found_first() {
        use std::os::unix::fs::symlink;
        let (root, mut instance) = instance(Vec::new());
        let before = snapshot(&root);
        assert_eq!(instance.obstacles().unwrap(), Vec::<String>::new());
        assert_eq!(snapshot(&root), before);
        let real = instance.config_file.clone();
        instance.config_file = root.join("linked.json");
        symlink(&real, &instance.config_file).unwrap();
        symlink(root.join("unrelated.bak"), root.join("maker/proof")).unwrap();
        let found = instance.obstacles().unwrap().join("\n");
        assert!(found.contains("SEAL_RELAYER_CONFIG cannot be replaced"));
        assert!(found.contains("maker/proof is a link"), "{found}");
        fs::remove_file(root.join("maker/proof")).unwrap();
        instance.config_file = real;
        for (file, named) in [
            ("fee-account", "fee-account is a link"),
            ("maker", "maker is a link"),
            ("fee-notes.jsonl", "fee-notes.jsonl is a link"),
        ] {
            let aside = root.join(format!("{file}.aside"));
            fs::rename(root.join(file), &aside).unwrap();
            symlink(&aside, root.join(file)).unwrap();
            let found = instance.obstacles().unwrap().join("\n");
            assert!(found.contains(named), "{found}");
            fs::remove_file(root.join(file)).unwrap();
            fs::rename(&aside, root.join(file)).unwrap();
        }
        fs::remove_dir_all(root).unwrap();
    }
}
