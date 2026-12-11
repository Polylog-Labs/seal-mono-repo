//! The `seal-stark` subprocesses of the batch route: `batch-check` at admission and `aggregate`
//! before settlement. Each runs with a deadline and is killed past it; on Linux it runs with
//! `oom_score_adj` 1000, so when the box runs short of memory the kernel kills the aggregation and
//! not the service.

use crate::config::Config;
use alloy::primitives::{Address, B256};
use anyhow::{Context, Result, bail, ensure};
use std::{path::Path, process::Stdio, time::Duration};
use tokio::process::Command;

/// How long `batch-check` may take: one client proof's verification, well under a second.
const CHECK_SECONDS: u64 = 30;

/// The terms `batch-check` holds a slot's proof to, as its quote states them.
#[derive(Clone, Debug)]
pub struct Terms {
    pub chain_id: u64,
    pub pool: Address,
    pub position: B256,
    pub expiry: u64,
    pub relayer: Address,
    pub recipient: Option<Address>,
    pub fee: String,
    pub memo_hash: B256,
    pub hint: B256,
    pub public_out: String,
    /// The fee note's preimage digest and shares, when the fee is paid as a note.
    pub fee_note: Option<(String, String)>,
}

impl Terms {
    /// The terms an admitted slot was checked against, again: from its record and the shares its
    /// proof sends out.
    pub fn of(config: &Config, slot: &super::Slot, public_out: alloy::primitives::U256) -> Self {
        Self {
            chain_id: config.chain_id,
            pool: config.pool,
            position: slot.quote.fee_position,
            expiry: slot.side.expiry,
            relayer: slot.side.relayer,
            recipient: Some(slot.side.recipient).filter(|r| !r.is_zero()),
            fee: slot.side.fee.clone(),
            memo_hash: slot.side.memo_hash,
            hint: slot.side.hint,
            public_out: public_out.to_string(),
            fee_note: slot
                .quote
                .fee_note
                .as_ref()
                .map(|note| (note.pre.to_string(), slot.quote.fee.clone())),
        }
    }
}

fn command(config: &Config) -> Command {
    let binary = config.batch.seal_stark();
    let mut command = if cfg!(target_os = "linux") {
        let mut command = Command::new("/bin/sh");
        command
            .arg("-c")
            .arg("echo 1000 > /proc/self/oom_score_adj 2>/dev/null; exec \"$@\"")
            .arg("seal-stark")
            .arg(binary);
        command
    } else {
        Command::new(binary)
    };
    command
        .stdin(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    command
}

async fn run(mut command: Command, seconds: u64, what: &str) -> Result<String> {
    let output = tokio::time::timeout(Duration::from_secs(seconds), command.output())
        .await
        .with_context(|| format!("{what} timed out after {seconds} s"))??;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let last = stderr.lines().last().unwrap_or("").trim().to_owned();
        bail!("{what} failed: {last}");
    }
    Ok(String::from_utf8(output.stdout)?)
}

/// Checks a batch client proof at `proof` against `terms` and the batch tag, and returns its two
/// nullifiers.
pub async fn check(config: &Config, proof: &Path, terms: &Terms) -> Result<[B256; 2]> {
    let mut command = command(config);
    command
        .arg("batch-check")
        .arg("--proof")
        .arg(proof)
        .args(["--chain-id", &terms.chain_id.to_string()])
        .args(["--pool", &terms.pool.to_string()])
        .args(["--position", &terms.position.to_string()])
        .args(["--expiry", &terms.expiry.to_string()])
        .args(["--relayer", &terms.relayer.to_string()])
        .args(["--fee", &terms.fee])
        .args(["--memo-hash", &terms.memo_hash.to_string()])
        .args(["--hint", &terms.hint.to_string()])
        .args(["--public-out", &terms.public_out])
        .stdout(Stdio::piped());
    if let Some(recipient) = terms.recipient {
        command.args(["--recipient", &recipient.to_string()]);
    }
    if let Some((pre, shares)) = &terms.fee_note {
        command.args(["--fee-pre", pre, "--fee-shares", shares]);
    }
    let stdout = run(command, CHECK_SECONDS, "batch-check").await?;
    let words = stdout
        .lines()
        .next()
        .unwrap_or("")
        .split_whitespace()
        .map(str::parse::<B256>)
        .collect::<Result<Vec<_>, _>>()
        .context("batch-check printed no nullifiers")?;
    ensure!(
        words.len() == 2 && words[0] != words[1],
        "batch-check printed no nullifiers"
    );
    Ok([words[0], words[1]])
}

/// Aggregates the client proofs `files`, in slot order, into the settlement package in `out`.
pub async fn aggregate(config: &Config, files: &[std::path::PathBuf], out: &Path) -> Result<()> {
    let key = config.batch.root_key();
    let mut command = command(config);
    command
        .arg("aggregate")
        .args(["--slots", "16"])
        .arg("--key")
        .arg(&key)
        .args(["--threads", &config.batch.threads.to_string()])
        .arg("--out")
        .arg(out)
        .args(files)
        .stdout(Stdio::null());
    if let Some(scratch) = &config.batch.scratch {
        command.args(["--scratch", scratch]);
    }
    run(
        command,
        config.batch.aggregate_timeout_seconds,
        "seal-stark aggregate",
    )
    .await
    .map(drop)
}
