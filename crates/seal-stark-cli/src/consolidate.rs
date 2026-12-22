//! Consolidation proofs against a SealPool (docs/SPEC.md §6). The proving, the witness JSON and
//! the calldata live in `seal_client::consolidate`, shared with the browser prover.
//!
//! * `seal-stark consolidate --in FILE [--in FILE ...] --leaves FILE --chain-id N --pool A
//!   [--relayer A] [--memo FILE | --memo-hash HEX] --expiry T --merged-out FILE [--out FILE]`: proves a
//!   consolidation of one to eight notes of one key and one position (note files of `deposit`)
//!   into one note of the same key, with OS randomness (masks, salts, the merged note's
//!   blinding, the dummy inputs and their slots). Writes the merged note file and the proof
//!   JSON with the `SealPool.consolidate` calldata. `--leaves` as for `transact`.
//!   With `--words FILE` (the 24 recovery words) the merged note derives from the words and the
//!   first nullifier, and `--memo` gets the consolidation's recovery hint (SPEC §1.2, §4.13).
//!   `seal-stark consolidate --witness FILE --merged-out FILE [--out FILE]` takes the same inputs as
//!   one JSON witness (docs/SPEC.md §7.2), the format of the browser prover.

use anyhow::Result;
use rand::rngs::StdRng;
use seal_client::codec::{pv_digest, tree_of};
use seal_client::consolidate::{
    ConsolidateRequest, N_IN, PV_CM_OUT, PV_ROOT, consolidate as prove_consolidate,
    consolidated_json,
};
use seal_client::membership::Membership;

use crate::args::Args;
use crate::codec::{emit, write};
use crate::proof_args::{ProofInputs, ctx_and_memo, read_witness, words_account};

/// The request of `--witness FILE`, or of the flags.
fn consolidate_request(a: &Args) -> Result<ConsolidateRequest> {
    if let Some(req) = read_witness(a, ConsolidateRequest::from_json)? {
        return Ok(req);
    }
    let inputs = ProofInputs::from_args(a)?;
    let (ctx, memo) = ctx_and_memo(a, false, None)?;
    Ok(ConsolidateRequest {
        inputs: inputs.notes,
        indices: inputs.indices,
        membership: Membership::Leaves(tree_of(&inputs.leaves)),
        words: words_account(a, ctx.chain_id, ctx.pool)?,
        ctx,
        memo,
    })
}

/// `seal-stark consolidate`: prove a consolidation from note files and the pool's leaves (or a JSON
/// witness), with OS randomness.
pub fn consolidate(a: &Args) -> Result<()> {
    let p = a.profile()?;
    let mut rng: StdRng = rand::make_rng();
    let req = consolidate_request(a)?;
    let c = prove_consolidate(&p, &p.config(), &req, &mut rng)?;
    write(a.req("--merged-out")?, c.merged.json())?;
    let pv = &c.proved.pv;
    emit(
        a,
        &consolidated_json(&c, &c.ctx, &c.extra(), true)?,
        |path| {
            format!(
                "{path}: root {} cm {} ({} notes + {} dummies)",
                pv_digest(pv, PV_ROOT),
                pv_digest(pv, PV_CM_OUT),
                req.inputs.len(),
                N_IN - req.inputs.len()
            )
        },
    )
}
