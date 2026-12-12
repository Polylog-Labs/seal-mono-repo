//! Wallets that derive from their 24 recovery words (docs/SPEC.md §1.2, §4.13, §4.14): deposit
//! note files, hint operations by name, and the rebuild from a JSON file of decoded pool logs.
//! Shared by the CLI (`seal-stark note --words`, `seal-stark recover`) and the browser prover
//! (`depositNote`, `rebuild`). The transact and consolidation provers take the words through
//! their witnesses (`crate::transact`, `crate::consolidate`).

use anyhow::{Context, Result, anyhow, bail};
use rand::RngExt;
use rand::rngs::StdRng;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::codec::{digest, digest_hex, hex, word};
use crate::notes::{NoteFile, PendingOpening, Position};
use seal_core::F;
use seal_core::hash::Digest;
use seal_core::keys::{Account, DEPOSIT_NONCE_BYTES, Op, PoolAccount};
use seal_core::note::Owner;
use seal_core::recover::{Event, Log, Opening, Rebuilt, rebuild};

/// The account of `words` (24 BIP-39 words, any spelling SPEC §1.2 accepts) on one pool.
pub fn pool_account(words: &str, chain_id: u64, pool: [u8; 20]) -> Result<PoolAccount> {
    let account = Account::from_words(words).context("recovery words")?;
    Ok(PoolAccount::new(&account, chain_id, pool))
}

/// A precommitment for a deposit: a fresh 128-bit deposit nonce from `rng` (OS randomness),
/// the `blind` it derives (`deposit.rho`) and its deposit hint (SPEC §1.2, §4.13).
pub fn deposit_note(a: &PoolAccount, rng: &mut StdRng) -> Result<NoteFile> {
    let n: [u8; DEPOSIT_NONCE_BYTES] = rng.random();
    Ok(NoteFile {
        sk: a.sk,
        owner: a.deposit_owner(&n)?,
        note: None,
        pending: None,
        deposit_hint: Some(a.domain.deposit_hint(&n)),
    })
}

/// Hint operations by name (SPEC §4.13).
const OPS: [(&str, Op); 9] = [
    ("withdraw", Op::Withdraw),
    ("transfer", Op::Transfer),
    ("direct", Op::Direct),
    ("split", Op::Split),
    ("refund", Op::Refund),
    ("intent", Op::Intent),
    ("conversion", Op::Conversion),
    ("rfq", Op::Rfq),
    ("consolidate", Op::Consolidate),
];

/// The hint operation named `name`.
pub fn op_named(name: &str) -> Result<Op> {
    OPS.iter()
        .find(|(n, _)| *n == name)
        .map(|(_, op)| *op)
        .ok_or_else(|| anyhow!("unknown hint operation {name}"))
}

/// The JSON file of decoded pool logs that `seal-stark recover` and `rebuild` read: the listed
/// positions (`PositionRegistered`) and the `Deposit`, `Transact` and `Consolidate` events in
/// log order, each with its transaction hash and hint (zero when absent).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LogsJson {
    positions: Vec<String>,
    logs: Vec<LogJson>,
}

#[derive(Deserialize)]
#[serde(tag = "event")]
enum LogJson {
    Deposit {
        tx: String,
        position: String,
        cm: String,
        index: u32,
        shares: String,
        hint: Option<String>,
    },
    Transact {
        tx: String,
        nf: [String; 2],
        cm: [String; 3],
        #[serde(rename = "firstIndex")]
        first_index: u32,
        hint: Option<String>,
    },
    Consolidate {
        tx: String,
        nf: [String; 8],
        cm: String,
        index: u32,
        hint: Option<String>,
    },
}

fn digests<const N: usize>(xs: &[String; N]) -> Result<[Digest; N]> {
    let v = xs.iter().map(|x| digest(x)).collect::<Result<Vec<_>>>()?;
    v.try_into().map_err(|_| anyhow!("{N} digests"))
}

fn hint_of(h: &Option<String>) -> Result<[u8; 32]> {
    h.as_deref()
        .map(word)
        .transpose()
        .map(Option::unwrap_or_default)
}

impl LogJson {
    fn log(&self) -> Result<Log> {
        Ok(match self {
            LogJson::Deposit {
                tx,
                position,
                cm,
                index,
                shares,
                hint,
            } => Log {
                tx: word(tx)?,
                event: Event::Deposit {
                    position: Position::parse(position)?.asset(),
                    cm: digest(cm)?,
                    index: *index,
                    shares: shares.parse().context("shares")?,
                    hint: hint_of(hint)?,
                },
            },
            LogJson::Transact {
                tx,
                nf,
                cm,
                first_index,
                hint,
            } => Log {
                tx: word(tx)?,
                event: Event::Transact {
                    nf: digests(nf)?,
                    cm: digests(cm)?,
                    first_index: *first_index,
                    hint: hint_of(hint)?,
                },
            },
            LogJson::Consolidate {
                tx,
                nf,
                cm,
                index,
                hint,
            } => Log {
                tx: word(tx)?,
                event: Event::Consolidate {
                    nf: digests(nf)?,
                    cm: digest(cm)?,
                    index: *index,
                    hint: hint_of(hint)?,
                },
            },
        })
    }
}

/// The note file of a rebuilt note, in its listed position.
fn note_file(a: &PoolAccount, positions: &[Position], o: &Opening) -> Result<NoteFile> {
    let pos = *positions
        .iter()
        .find(|p| p.asset() == o.asset())
        .ok_or_else(|| anyhow!("a rebuilt note outside the listed positions"))?;
    let note = Some((pos, o.shares()));
    Ok(match o {
        Opening::Note(n) => NoteFile {
            sk: a.sk,
            owner: n.owner,
            note,
            pending: None,
            deposit_hint: None,
        },
        Opening::Pending(p) => NoteFile {
            sk: a.sk,
            owner: Owner {
                pk: a.pk,
                blind: [F::new(0); 7],
            },
            note,
            pending: Some(PendingOpening {
                recipient_pk: p.recipient_pk,
                refund_pk: p.refund_pk,
                rho: p.rho,
            }),
            deposit_hint: None,
        },
    })
}

/// The rebuild as JSON: `notes` (leaf index, spent flag and note file of every note the words
/// rebuild) and `unopened` (pending payments to another account's key, SPEC §4.14).
pub fn rebuilt_json(a: &PoolAccount, positions: &[Position], r: &Rebuilt) -> Result<String> {
    let notes = r
        .kept
        .iter()
        .map(|k| {
            let f = note_file(a, positions, &k.opening)?;
            let note: Value = serde_json::from_str(&f.json()).context("note JSON")?;
            Ok(json!({ "index": k.index, "spent": k.spent, "note": note }))
        })
        .collect::<Result<Vec<_>>>()?;
    let unopened = r
        .unopened
        .iter()
        .map(|u| {
            let pos = positions
                .iter()
                .find(|p| p.asset() == u.asset)
                .ok_or_else(|| anyhow!("an unopened payment outside the listed positions"))?;
            Ok(json!({
                "index": u.index,
                "cm": digest_hex(&u.cm),
                "position": hex(&pos.word()),
                "shares": u.shares.to_string(),
            }))
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(serde_json::to_string_pretty(&json!({ "notes": notes, "unopened": unopened }))? + "\n")
}

/// Rebuilds the account `a` from a logs file (SPEC §4.14) as [`rebuilt_json`].
pub fn rebuild_json(a: &PoolAccount, logs: &str) -> Result<String> {
    let j: LogsJson = serde_json::from_str(logs).context("logs JSON")?;
    let positions = j
        .positions
        .iter()
        .map(|p| Position::parse(p))
        .collect::<Result<Vec<_>>>()?;
    if positions.is_empty() {
        bail!("no listed positions");
    }
    let logs = j
        .logs
        .iter()
        .map(LogJson::log)
        .collect::<Result<Vec<_>>>()?;
    let assets: Vec<_> = positions.iter().map(Position::asset).collect();
    let r = rebuild(a, &assets, &logs)?;
    rebuilt_json(a, &positions, &r)
}

#[cfg(test)]
mod tests;
