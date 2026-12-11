//! Shared flags and file inputs for pool proofs (docs/SPEC.md §2.2, §6.2, §7.2, §A.1).

use anyhow::{Context, Result, bail};
use seal_client::codec::{addr, opt_addr, opt_amount, opt_word};
use seal_client::memo;
use seal_client::notes::NoteFile;
use seal_client::words::pool_account;
use seal_core::hash::Digest;
use seal_core::keys::PoolAccount;
use seal_core::statement::TransactCtx;

use crate::args::Args;
use crate::codec::{read, read_bytes, read_leaves};
use crate::notes::read_note;

/// The note files and indexed leaves shared by direct proofs supplied with flags.
pub struct ProofInputs {
    pub notes: Vec<NoteFile>,
    /// The leaf index of each note.
    pub indices: Vec<u32>,
    pub leaves: Vec<Digest>,
}

impl ProofInputs {
    /// `--in FILE` per note, with `--index N` per note in the same order. Without `--index`, each
    /// note's commitment must sit at exactly one leaf: one commitment at several leaves (two
    /// deposits of one amount through one deposit address) needs the index.
    pub fn from_args(a: &Args) -> Result<Self> {
        let notes: Vec<NoteFile> = a
            .all("--in")
            .into_iter()
            .map(read_note)
            .collect::<Result<_>>()?;
        let leaves = read_leaves(a.req("--leaves")?)?;
        let given = a.all("--index");
        let indices = if given.is_empty() {
            notes
                .iter()
                .map(|n| leaf_of(n, &leaves))
                .collect::<Result<_>>()?
        } else {
            if given.len() != notes.len() {
                bail!("give one --index per --in");
            }
            given
                .into_iter()
                .map(|i| i.parse().with_context(|| format!("--index {i}")))
                .collect::<Result<_>>()?
        };
        Ok(Self {
            notes,
            indices,
            leaves,
        })
    }
}

/// The one leaf that holds `note`'s commitment.
pub fn leaf_of(note: &NoteFile, leaves: &[Digest]) -> Result<u32> {
    let cm = note
        .cm()
        .context("the note file has no position and shares (run deposit)")?;
    let mut at = leaves.iter().enumerate().filter(|(_, l)| **l == cm);
    match (at.next(), at.next()) {
        (Some((i, _)), None) => Ok(i as u32),
        (None, _) => bail!("a note is not among the pool's leaves"),
        (Some(_), Some(_)) => bail!("a note's commitment is at several leaves: give --index"),
    }
}

/// Loads a JSON witness when `--witness` is present. That file supplies the proof inputs.
pub fn read_witness<T>(a: &Args, parse: impl FnOnce(&str) -> Result<T>) -> Result<Option<T>> {
    a.get("--witness")
        .map(|path| parse(&read(path)?).with_context(|| path.to_string()))
        .transpose()
}

/// The transaction context and the memo bytes it binds. Consolidation sets recipient, fee and
/// action hash to zero (SPEC §6.2). `expiry` is the default if `--expiry` is absent.
pub fn ctx_and_memo(
    a: &Args,
    with_payout: bool,
    expiry: Option<&str>,
) -> Result<(TransactCtx, Option<Vec<u8>>)> {
    let payout = |flag| if with_payout { a.get(flag) } else { None };
    let chain_id = a.num("--chain-id", None)?;
    let pool = addr(a.req("--pool")?)?;
    let recipient = opt_addr(payout("--recipient"))?;
    let relayer = opt_addr(a.get("--relayer"))?;
    let fee = opt_amount(payout("--fee"), "--fee")?;
    let action_hash = opt_word(payout("--action-hash"))?;
    let memo = a
        .get("--memo")
        .map(|path| memo::check(read_bytes(path)?).with_context(|| path.to_string()))
        .transpose()?;
    let memo_hash = match (&memo, a.get("--memo-hash")) {
        (Some(_), Some(_)) => bail!("--memo binds its own hash: drop --memo-hash"),
        (Some(m), None) => memo::memo_hash(m),
        (None, hash) => opt_word(hash)?,
    };
    let ctx = TransactCtx {
        chain_id,
        pool,
        recipient,
        relayer,
        fee,
        action_hash,
        memo_hash,
        hint: opt_word(a.get("--hint"))?,
        expiry: a.num("--expiry", expiry)?,
    };
    Ok((ctx, memo))
}

/// The account of `--words FILE` (the 24 recovery words, SPEC §1.2) on the pool of `ctx`.
pub fn words_account(a: &Args, chain_id: u64, pool: [u8; 20]) -> Result<Option<PoolAccount>> {
    a.get("--words")
        .map(|path| pool_account(&read(path)?, chain_id, pool).with_context(|| path.to_string()))
        .transpose()
}
