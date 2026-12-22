//! Transact proofs against a SealPool (docs/SPEC.md §2, §4, §7). The proving, witness JSON
//! and calldata are shared with the browser through `seal_client::transact`.
//!
//! * `seal-stark transact --in FILE [--in FILE] --leaves FILE [--to-pre HEX --to-shares N]
//!   [--fee-pre HEX --fee-shares N] [--refund 1] [--public-out N] [--change-out FILE]
//!   --chain-id N --pool A [--recipient A] [--relayer A] [--fee N] [--action-hash HEX]
//!   [--memo FILE | --memo-hash HEX] --expiry T [--out FILE]`: proves a transfer, withdraw, claim or refund
//!   (masks, salts, blindings and dummy nullifiers from OS randomness) and writes its public
//!   values, proof and calldata (`transact`, or `transactForAction` when the action hash is
//!   nonzero). Output 0 pays `--to-pre` (a zero-share note to self by default), output 1 is the
//!   change to the first input's key, output 2 the relayer's private fee note `--fee-pre`
//!   (a zero-share note to self by default; SPEC §2.1). A pending input is claimed, or with
//!   `--refund 1` refunded (SPEC §1.7). `leaves` holds `INDEX CM [CM...]` lines from the pool's
//!   `Deposit` and `Transact` events (index in decimal or 0x hex; consecutive leaves).
//!   `--memo FILE` (exactly `MEMO_BYTES`) binds `memoHash = keccak256(memo)` and writes the memo
//!   beside the proof (`memo` in the proof JSON) for delivery off chain (SPEC §4.13); the
//!   calldata carries only the hash.
//!   With `--words FILE` (the 24 recovery words) the change and the notes to self derive from
//!   the words and the action's first nullifier, `--memo` gets the action's recovery hint
//!   (SPEC §1.2, §4.13), and output 0 may be the account's own note (`--to-self 1`), a pending
//!   payment to another key (`--to-pending-pk HEX`) or to the action's payment link
//!   (`--to-link 1`), each with `--to-shares N`. `--hint-op NAME` overrides the hint's
//!   operation (intent, conversion, rfq with `--received N`); `--payment-out FILE` writes the
//!   account's copy of output 0 and `--link-out FILE` the link's note file.
//!   `seal-stark transact --witness FILE [--change-out FILE] [--payment-out FILE] [--link-out FILE]
//!   [--out FILE]` takes the same inputs as one JSON witness (docs/SPEC.md §7.2), the format
//!   of the browser prover.

use anyhow::{Result, bail};
use rand::rngs::StdRng;
use seal_client::codec::{digest, pv_digest, tree_of};
use seal_client::membership::Membership;
use seal_client::transact::{
    DIGEST_LEN, DerivedPayment, FromWords, PV_CM_OUT, PV_NF, PV_ROOT, TransactRequest,
    transact as prove_transact,
};
use seal_client::words::op_named;

use crate::args::Args;
use crate::codec::{emit, write};
use crate::proof_args::{ProofInputs, ctx_and_memo, read_witness, words_account};

/// The request of `--witness FILE`, or of the flags.
fn transact_request(a: &Args) -> Result<TransactRequest> {
    if let Some(req) = read_witness(a, TransactRequest::from_json)? {
        return Ok(req);
    }
    let paid = |pre: &str, shares: &str| -> Result<Option<(_, u128)>> {
        match a.get(pre) {
            Some(h) => Ok(Some((digest(h)?, a.num::<u128>(shares, None)?))),
            None => Ok(None),
        }
    };
    let inputs = ProofInputs::from_args(a)?;
    let to = paid("--to-pre", "--to-shares")?;
    let fee_to = paid("--fee-pre", "--fee-shares")?;
    let refund = a.num::<u8>("--refund", Some("0"))? == 1;
    let public_out = a.num("--public-out", Some("0"))?;
    let (ctx, memo) = ctx_and_memo(a, true, None)?;
    let derived = match (
        a.get("--to-self"),
        a.get("--to-pending-pk"),
        a.get("--to-link"),
    ) {
        (None, None, None) => None,
        (Some("1"), None, None) => Some(DerivedPayment::Own),
        (None, Some(k), None) => Some(DerivedPayment::Pending(digest(k)?)),
        (None, None, Some("1")) => Some(DerivedPayment::Link),
        _ => bail!("give one of --to-self 1, --to-pending-pk HEX, --to-link 1"),
    };
    if derived.is_some() && to.is_some() {
        bail!("give --to-pre or a derived payment, not both");
    }
    let payment = derived
        .map(|d| Ok::<_, anyhow::Error>((d, a.num::<u128>("--to-shares", None)?)))
        .transpose()?;
    let words = match words_account(a, ctx.chain_id, ctx.pool)? {
        Some(account) => Some(FromWords {
            account,
            payment,
            op: a.get("--hint-op").map(op_named).transpose()?,
            received: a.num("--received", Some("0"))?,
        }),
        None if payment.is_some() || a.get("--hint-op").is_some() => {
            bail!("--to-self, --to-pending-pk, --to-link and --hint-op need --words")
        }
        None => None,
    };
    Ok(TransactRequest {
        inputs: inputs.notes,
        indices: inputs.indices,
        membership: Membership::Leaves(tree_of(&inputs.leaves)),
        to,
        fee_to,
        refund,
        public_out,
        ctx,
        memo,
        words,
    })
}

/// `seal-stark transact`: prove a transfer, withdraw, claim or refund from note files and the pool's leaves (or a
/// JSON witness), with OS randomness.
pub fn transact(a: &Args) -> Result<()> {
    let p = a.profile()?;
    let mut rng: StdRng = rand::make_rng();
    let req = transact_request(a)?;
    let t = prove_transact(&p, &p.config(), &req, &mut rng)?;
    if let Some(path) = a.get("--change-out") {
        write(path, t.change.json())?;
    }
    for (flag, f) in [("--payment-out", &t.payment), ("--link-out", &t.link)] {
        match (a.get(flag), f) {
            (Some(path), Some(f)) => write(path, f.json())?,
            (Some(_), None) => bail!("{flag}: the proof makes no such note"),
            (None, _) => {}
        }
    }
    let d = |k: usize| pv_digest(&t.proved.pv, k);
    emit(a, &t.json(), |path| {
        format!(
            "{path}: root {} nf {} {} cm {} {} {}",
            d(PV_ROOT),
            d(PV_NF),
            d(PV_NF + DIGEST_LEN),
            d(PV_CM_OUT),
            d(PV_CM_OUT + DIGEST_LEN),
            d(PV_CM_OUT + 2 * DIGEST_LEN)
        )
    })
}
