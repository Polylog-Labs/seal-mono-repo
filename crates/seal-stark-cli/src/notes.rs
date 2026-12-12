//! Keys, precommitments and funded note files (docs/SPEC.md §1, §4.1, §7.1).
//!
//! * `seal-stark note [--key FILE] [--out FILE]`: a fresh key (`sk`, OS randomness) and
//!   precommitment `pre`; with `--key`, a fresh precommitment of that file's key.
//!   `seal-stark note --words FILE --chain-id N --pool A [--out FILE]`: a precommitment of the key of
//!   the 24 recovery words for a deposit: a fresh deposit nonce (OS randomness) derives its
//!   blinding, and the note file carries the deposit hint (SPEC §1.2, §4.13).
//! * `seal-stark recover --words FILE --chain-id N --pool A --logs FILE [--out FILE]`: rebuilds the
//!   account's notes from the pool's decoded logs (SPEC §4.14): every note with its leaf index
//!   and spent flag, and the pending payments it cannot open.
//! * `seal-stark deposit (--note FILE | --pre HEX) (--token A --mode M | --position HEX) --shares N
//!   [--out FILE]`: the position id, `pre` and `cm` of a note; with `--note` and `--out`, writes
//!   the spendable note file (key, blinding, position, shares, commitment).
//! * `seal-stark pending --key FILE (--recipient-pk HEX | --refund-pk HEX) [--rho LIST] [--out FILE]`:
//!   a reclaimable note's opening (SPEC §1.7) held by `--key`: with `--refund-pk` the key is the
//!   recipient's, with `--recipient-pk` the sender's (refund key). Prints `pendPre`, the
//!   precommitment a sender pays to; both parties' files share `rho` (pass the sender's
//!   `--rho` to the recipient's call).

use std::array;

use anyhow::{Context, Result, anyhow, bail};
use p3_field::PrimeCharacteristicRing;
use rand::rngs::StdRng;
use seal_client::codec::{addr, digest, digest_hex, hex};
use seal_client::notes::{NoteFile, PendingOpening, Spend};
use seal_client::words::{deposit_note, pool_account, rebuild_json};
use seal_core::F;
use seal_core::keys::PoolAccount;
use seal_core::note::{commitment, pk, random_digest};
use seal_core::pending::RHO_LEN;

use crate::args::Args;
use crate::codec::{emit, read, read_leaves, write};

/// The note file at `path`.
pub fn read_note(path: &str) -> Result<NoteFile> {
    NoteFile::parse(&read(path)?).with_context(|| path.to_string())
}

/// The account of `--words` on the pool of `--chain-id` and `--pool`.
fn words_pool_account(a: &Args, words: &str) -> Result<PoolAccount> {
    let chain_id = a.num("--chain-id", None)?;
    let pool = addr(a.req("--pool")?)?;
    pool_account(&read(words)?, chain_id, pool).with_context(|| words.to_string())
}

/// `seal-stark note`: a fresh key and precommitment from OS randomness, or with `--words` a
/// deposit precommitment of the words' key.
pub fn note(a: &Args) -> Result<()> {
    let mut rng: StdRng = rand::make_rng();
    if let Some(words) = a.get("--words") {
        if a.get("--key").is_some() {
            bail!("give --key or --words, not both");
        }
        let account = words_pool_account(a, words)?;
        let f = if let Some(path) = a.get("--credit-for") {
            let note = read_note(path)?;
            if note.sk != account.sk {
                bail!("credit input does not belong to the recovery account");
            }
            let leaves = read_leaves(a.req("--leaves")?)?;
            let index = match a.get("--credit-index") {
                Some(i) => i.parse().with_context(|| format!("--credit-index {i}"))?,
                None => crate::proof_args::leaf_of(&note, &leaves)?,
            };
            let input = Spend::from_file(&note, index, &leaves)?;
            let scope = seal_core::statement::scope(account.domain.chain_id, &account.domain.pool);
            NoteFile {
                sk: account.sk,
                owner: account.credit_owner(&input.nullifier(&scope))?,
                note: None,
                pending: None,
                deposit_hint: None,
            }
        } else {
            deposit_note(&account, &mut rng)?
        };
        return emit(a, &f.json(), |_| digest_hex(&f.owner.pre()));
    }
    if a.get("--credit-for").is_some() {
        bail!("--credit-for needs --words");
    }
    let sk = a
        .get("--key")
        .map(|k| read_note(k).map(|f| f.sk))
        .transpose()?;
    let f = NoteFile::random(&mut rng, sk);
    emit(a, &f.json(), |_| digest_hex(&f.owner.pre()))
}

/// `seal-stark pending`: a reclaimable note's opening held by `--key` (SPEC §1.7).
pub fn pending(a: &Args) -> Result<()> {
    let mut rng: StdRng = rand::make_rng();
    let key = read_note(a.req("--key")?)?;
    let mine = pk(&key.sk);
    let (recipient_pk, refund_pk) = match (a.get("--recipient-pk"), a.get("--refund-pk")) {
        (Some(r), None) => (digest(r)?, mine),
        (None, Some(r)) => (mine, digest(r)?),
        _ => bail!("need exactly one of --recipient-pk (sender) and --refund-pk (recipient)"),
    };
    let rho = match a.get("--rho") {
        Some(l) => {
            let v = l
                .split(',')
                .map(|x| x.trim().parse::<u32>().map(F::from_u32))
                .collect::<Result<Vec<_>, _>>()
                .context("--rho")?;
            <[F; RHO_LEN]>::try_from(v).map_err(|_| anyhow!("--rho takes {RHO_LEN} elements"))?
        }
        None => array::from_fn(|_| random_digest(&mut rng)[0]),
    };
    let f = NoteFile {
        pending: Some(PendingOpening {
            recipient_pk,
            refund_pk,
            rho,
        }),
        ..key
    };
    emit(a, &f.json(), |_| digest_hex(&f.pre()))
}

/// `seal-stark deposit`: the position id, precommitment and commitment of a note.
pub fn deposit(a: &Args) -> Result<()> {
    if a.get("--position").is_none() {
        a.req("--token")?;
    }
    let pos = a.position()?;
    let shares: u128 = a.num("--shares", None)?;
    let (pre, file) = match (a.get("--note"), a.get("--pre")) {
        (Some(n), _) => {
            let mut f = read_note(n)?;
            f.note = Some((pos, shares));
            (f.pre(), Some(f))
        }
        (None, Some(p)) => (digest(p)?, None),
        (None, None) => bail!("need --note FILE or --pre HEX"),
    };
    let cm = commitment(&pre, &pos.asset(), shares);
    if let Some(out) = a.get("--out") {
        let f = file.ok_or_else(|| anyhow!("--out needs --note"))?;
        write(out, f.json())?;
    }
    println!(
        "{{\"position\": \"{}\", \"pre\": \"{}\", \"shares\": \"{shares}\", \"cm\": \"{}\"}}",
        hex(&pos.word()),
        digest_hex(&pre),
        digest_hex(&cm)
    );
    Ok(())
}

/// `seal-stark recover`: the account's notes from its words and the pool's logs (SPEC §4.14).
pub fn recover(a: &Args) -> Result<()> {
    let account = words_pool_account(a, a.req("--words")?)?;
    let logs = a.req("--logs")?;
    let j = rebuild_json(&account, &read(logs)?).with_context(|| logs.to_string())?;
    emit(a, &j, |path| format!("{path}: rebuilt"))
}
