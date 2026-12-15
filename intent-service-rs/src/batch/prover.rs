//! The `seal-stark` subprocesses of the batch route: `batch-check` at admission and `aggregate`
//! before settlement. Each runs with a deadline and is killed past it. On Linux each runs with
//! `oom_score_adj` 1000, so when the box runs short of memory the kernel kills the aggregation and
//! not the service, and `aggregate` runs at the lowest CPU and I/O priority (`nice 19`,
//! `ionice -c3` where installed), so the service, its database and direct sends come first while
//! it proves. An aggregation the kernel killed reports `Killed`: the engine tries again with
//! every large layer lazy (`SEAL_LAZY_LDE_LAYERS=all`) and charges the slots nothing for it.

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

/// An aggregation stopped by SIGKILL. This can indicate memory pressure.
#[derive(Debug)]
pub struct Killed;
impl std::fmt::Display for Killed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("seal-stark was killed (SIGKILL)")
    }
}
impl std::error::Error for Killed {}

/// Classify by type. Neither prover output nor a per-batch identifier belongs
/// in the operator's aggregation failure counters.
pub(super) fn failure_reason(error: &anyhow::Error) -> &'static str {
    if error.is::<tokio::time::error::Elapsed>() {
        "timeout"
    } else if error.is::<Killed>() {
        "killed"
    } else {
        "other"
    }
}

/// The `seal-stark` command; `background` runs it at the lowest CPU and I/O priority.
fn command(config: &Config, background: bool) -> Command {
    let binary = config.batch.seal_stark();
    let mut command = if cfg!(unix) {
        let priority = if background {
            "renice -n 19 -p $$ >/dev/null 2>&1; command -v ionice >/dev/null 2>&1 && ionice -c3 -p $$ >/dev/null 2>&1; "
        } else {
            ""
        };
        let mut command = Command::new("/bin/sh");
        command
            .arg("-c")
            .arg(format!(
                "echo 1000 > /proc/self/oom_score_adj 2>/dev/null; {priority}exec \"$@\""
            ))
            .arg("seal-stark")
            .arg(binary);
        command
    } else {
        Command::new(binary)
    };
    crate::runtime::child::Helper::Prover.prepare(command.as_std_mut());
    command.stdin(Stdio::null()).kill_on_drop(true);
    command
}

/// Runs `command` to its end or for `seconds`, and gives its result with all it wrote to stderr,
/// which a file holds so that a command stopped at its limit still leaves what it reported.
async fn run(mut command: Command, seconds: u64, what: &str) -> (Result<String>, String) {
    let stderr = match tempfile::NamedTempFile::new() {
        Ok(file) => file,
        Err(error) => return (Err(error.into()), String::new()),
    };
    let result = finish(&mut command, &stderr, seconds, what).await;
    let reported = std::fs::read(stderr.path()).unwrap_or_default();
    let reported = String::from_utf8_lossy(&reported).into_owned();
    (result, reported)
}

async fn finish(
    command: &mut Command,
    stderr: &tempfile::NamedTempFile,
    seconds: u64,
    what: &str,
) -> Result<String> {
    let child = command.stderr(stderr.reopen()?).spawn()?;
    let output = tokio::time::timeout(Duration::from_secs(seconds), child.wait_with_output())
        .await
        .with_context(|| format!("{what} timed out after {seconds} s"))??;
    #[cfg(unix)]
    if std::os::unix::process::ExitStatusExt::signal(&output.status) == Some(9) {
        return Err(Killed.into());
    }
    if !output.status.success() {
        let reported = std::fs::read(stderr.path()).unwrap_or_default();
        let reported = String::from_utf8_lossy(&reported);
        let last = reported.lines().last().unwrap_or("").trim();
        bail!("{what} failed: {last}");
    }
    Ok(String::from_utf8(output.stdout)?)
}

/// What the prover reported of its run: where its large arrays went, and each step's seconds and
/// memory.
fn steps(reported: &str) -> Vec<&str> {
    reported
        .lines()
        .filter(|line| {
            line.starts_with("scratch") || line.starts_with("[agg]") && line.contains(" seconds=")
        })
        .collect()
}

/// Checks a batch client proof at `proof` against `terms` and the batch tag, and returns its two
/// nullifiers.
pub async fn check(config: &Config, proof: &Path, terms: &Terms) -> Result<[B256; 2]> {
    let mut command = command(config, false);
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
    let stdout = run(command, CHECK_SECONDS, "batch-check").await.0?;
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

/// Reject a stale or truncated public key before accepting work or starting a proof.
/// The CLI independently compares the generated key after aggregation.
pub(super) fn checked_root_key(config: &Config) -> Result<std::path::PathBuf, &'static str> {
    use std::io::Read;
    const EXPECTED: &[u8] =
        include_bytes!("../../../seal-pool/packages/contracts/test/fixtures/seal/batch/root16.key");
    let path = config.batch.root_key();
    if !path.is_file() {
        return Err("root_key_missing");
    }
    let file = std::fs::File::open(&path).map_err(|_| "root_key_unreadable")?;
    let mut bytes = Vec::with_capacity(EXPECTED.len() + 1);
    file.take((EXPECTED.len() + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| "root_key_unreadable")?;
    if bytes != EXPECTED || !bytes.starts_with(seal_core::hash::ROOT_KEY_HEADER) {
        return Err("root_key_mismatch");
    }
    Ok(path)
}

/// Aggregates the client proofs `files`, in slot order, into the settlement package in `out`;
/// with `low_memory` every large layer keeps its low-degree extensions lazily.
pub async fn aggregate(
    config: &Config,
    files: &[std::path::PathBuf],
    out: &Path,
    low_memory: bool,
) -> Result<()> {
    let key = checked_root_key(config).map_err(anyhow::Error::msg)?;
    let mut command = command(config, true);
    if low_memory {
        command.env("SEAL_LAZY_LDE_LAYERS", "all");
    }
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
    command.env("PQ3_AGG_TRACE", "1");
    let (result, reported) = run(
        command,
        config.batch.aggregate_timeout_seconds,
        "seal-stark aggregate",
    )
    .await;
    crate::runtime::direct::log(
        "batch prover steps",
        serde_json::json!({"finished":result.is_ok(),"steps":steps(&reported)}),
    );
    result.map(drop)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn shell(script: &str) -> Command {
        let mut command = Command::new("/bin/sh");
        command
            .args(["-c", script])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .kill_on_drop(true);
        command
    }

    #[tokio::test]
    async fn a_stopped_command_leaves_the_steps_it_reported() {
        let script = "echo 'scratch: off (short disk)' >&2; \
            echo '[agg] Prove L1 node=0 seconds=1.500 rss' >&2; echo '[agg] table' >&2; \
            exec sleep 30";
        let (result, reported) = run(shell(script), 1, "prover").await;
        let error = result.unwrap_err();
        assert_eq!(error.to_string(), "prover timed out after 1 s");
        assert_eq!(failure_reason(&error), "timeout");
        assert_eq!(
            steps(&reported),
            [
                "scratch: off (short disk)",
                "[agg] Prove L1 node=0 seconds=1.500 rss"
            ]
        );
    }

    #[tokio::test]
    async fn a_command_gives_its_output_or_its_last_error() {
        let (result, _) = run(shell("echo out; echo note >&2"), 10, "prover").await;
        assert_eq!(result.unwrap(), "out\n");
        let (result, _) = run(shell("echo first >&2; echo last >&2; exit 3"), 10, "prover").await;
        assert_eq!(result.unwrap_err().to_string(), "prover failed: last");
        let (result, _) = run(shell("kill -9 $$"), 10, "prover").await;
        let error = result.unwrap_err();
        assert!(error.is::<Killed>());
        assert_eq!(failure_reason(&error), "killed");
        let (result, _) = run(
            shell("echo 'prover timed out after 1 s' >&2; exit 1"),
            10,
            "prover",
        )
        .await;
        assert_eq!(failure_reason(&result.unwrap_err()), "other");
    }
}
