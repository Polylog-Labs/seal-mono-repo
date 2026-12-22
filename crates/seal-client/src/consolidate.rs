//! Consolidation proofs from a wallet (docs/SPEC.md §6): the JSON witness, proving with the
//! Plonky3 and flat EVM checks, and the `SealPool.consolidate` calldata. `seal-stark consolidate`
//! and the browser prover (`seal-wasm`, `proveConsolidate`) share all of it.

use std::array;
use std::fmt::Write as _;

use anyhow::{Context, Result, anyhow, bail};
use p3_field::PrimeField32;
use rand::RngExt;
use rand::rngs::StdRng;
use serde::Deserialize;

use crate::codec::{addr, addr_word, fe_list, hex, keccak, opt_addr, pv_digest, u_word};
use crate::membership::{Membership, Merkle};
use crate::memo;
use crate::notes::{NoteFile, NoteJson, Spend};
use crate::transact::{DIGEST_LEN, Proved, append_bytes};
use crate::words::pool_account;
use seal_core::config::{DirectConfig, Profile};
use seal_core::evm::{Verifier, encode_proof};
use seal_core::keys::{HINT_BYTES, Hint, Op, PoolAccount};
use seal_core::note::{Note, random_digest};
use seal_core::prove::{prove_consolidate_with_config, verify_consolidate};
use seal_core::statement::{TransactCtx, scope};
use seal_core::trace::consolidate::{ConsolidateWitness, Input, Output, input_nullifier};

/// Inputs of `ConsolidateAir<8, 1>` (SPEC §6.1).
pub const N_IN: usize = 8;
/// Public-value offsets (SPEC §6.2): root, nf[8], cmOut, ctx.
pub const PV_ROOT: usize = 0;
const PV_NF: usize = 8;
pub const PV_CM_OUT: usize = 72;
pub const PV_LEN: usize = 93;
/// ABI head of `consolidate`: the bytes offset word, pv, relayer, memoHash, expiry.
const CONSOLIDATE_HEAD_WORDS: usize = 1 + PV_LEN + 4;
const CONSOLIDATE_SIG: &str = "consolidate(bytes,uint256[93],address,bytes32,bytes32,uint256)";

/// A proved consolidation: public values and ConsolidateVerifierP100T calldata, the merged
/// note (a note file of the inputs' key), and the ctx and memo it binds.
pub struct Consolidated {
    pub proved: Proved,
    pub merged: NoteFile,
    pub ctx: TransactCtx,
    pub memo: Option<Vec<u8>>,
    /// The consolidation's recovery hint (SPEC §4.13), with the words.
    pub hint: Option<[u8; HINT_BYTES]>,
}

impl Consolidated {
    /// The lines of the memo and the hint for [`consolidated_json`].
    pub fn extra(&self) -> String {
        memo::json_line(self.memo.as_deref())
    }
}

/// Checks that `inputs` can be merged by one proof: 1..8 distinct notes of one key and one
/// position (SPEC §6.1), and that `ctx` binds no recipient, fee or action (§6.2). Returns
/// their total.
pub fn check_inputs(inputs: &[Spend], ctx: &TransactCtx) -> Result<u128> {
    let first = inputs
        .first()
        .ok_or_else(|| anyhow!("need at least one input"))?;
    if inputs.len() > N_IN {
        bail!("at most {N_IN} inputs");
    }
    if inputs.iter().any(|s| s.sk != first.sk) {
        bail!("all inputs must be notes of one key");
    }
    if inputs.iter().any(|s| s.pos != first.pos) {
        bail!("all inputs must hold the same position");
    }
    for (i, a) in inputs.iter().enumerate() {
        if inputs[..i].iter().any(|b| b.index == a.index) {
            bail!("the same note twice (leaf {})", a.index);
        }
    }
    if ctx.recipient != [0; 20] || ctx.fee != 0 || ctx.action_hash != [0; 32] {
        bail!("a consolidation binds recipient = 0, fee = 0 and actionHash = 0");
    }
    inputs
        .iter()
        .map(|s| s.shares)
        .try_fold(0u128, u128::checked_add)
        .ok_or_else(|| anyhow!("total shares overflow"))
}

/// What a consolidation binds before proving: its inputs in their slots, the merged note, ctx,
/// memo and hint.
pub struct Plan {
    pub inputs: [Input; N_IN],
    pub out: Output,
    pub ctx: TransactCtx,
    pub memo: Option<Vec<u8>>,
    pub hint: Option<[u8; HINT_BYTES]>,
}

/// Lays `inputs` out for a proof bound to `ctx` and `memo`. The real inputs take slots drawn
/// from `rng` and the other slots dummy inputs with `rho` from `rng`. The merged note's
/// blinding comes from `rng`, or with `account` (whose key must hold the inputs) from
/// `output.rho` of the first nullifier, and the context binds the hint (SPEC §1.2,
/// §4.13).
pub fn plan(
    tree: &impl Merkle,
    inputs: &[Spend],
    ctx: &TransactCtx,
    memo: Option<&[u8]>,
    account: Option<&PoolAccount>,
    rng: &mut StdRng,
) -> Result<Plan> {
    let total = check_inputs(inputs, ctx)?;
    if inputs.iter().any(|s| s.pending.is_some()) {
        bail!("a consolidation spends ordinary notes only: claim pending notes first (SPEC §1.7)");
    }
    let (sk, pos) = (inputs[0].sk, inputs[0].pos);
    let asset = pos.asset();
    let mut slots: Vec<usize> = (0..N_IN).collect();
    for i in 0..N_IN {
        let j = i + rng.random_range(0..N_IN - i);
        slots.swap(i, j);
    }
    let mut ins: Vec<Input> = (0..N_IN)
        .map(|_| Input::Dummy {
            rho: random_digest(rng),
        })
        .collect();
    for (s, &slot) in inputs.iter().zip(&slots) {
        ins[slot] = Input::Note {
            note: Note {
                asset,
                shares: s.shares,
                owner: s.owner,
            },
            index: s.index,
            path: Box::new(tree.path(s.index)),
        };
    }
    let inputs: [Input; N_IN] = ins.try_into().map_err(|_| anyhow!("{N_IN} inputs"))?;
    let Some(a) = account else {
        return Ok(Plan {
            inputs,
            out: Output {
                blind: array::from_fn(|_| random_digest(rng)[0]),
                shares: total,
            },
            ctx: *ctx,
            memo: memo.map(<[u8]>::to_vec),
            hint: None,
        });
    };
    if a.sk != sk {
        bail!("the inputs are not notes of the words' key");
    }
    let nf0 = input_nullifier(&inputs[0], &sk, &asset, &scope(ctx.chain_id, &ctx.pool));
    let out = Output {
        blind: a.output_owner(&nf0, 0)?.blind,
        shares: total,
    };
    let cm = out.note(&sk, &asset).commitment();
    let hint = a.action_hint(
        &nf0,
        &[cm],
        Hint {
            op: Op::Consolidate,
            a: total,
            b: 0,
        },
    )?;
    let memo = memo.map(<[u8]>::to_vec);
    let mut ctx = *ctx;
    if ctx.hint != [0; 32] && ctx.hint != hint {
        bail!("hint differs from the hint derived from the recovery words");
    }
    ctx.hint = hint;
    Ok(Plan {
        inputs,
        out,
        ctx,
        memo,
        hint: Some(hint),
    })
}

/// Proves `plan` (of notes of `sk` in `pos`) under `config` (`Profile::config`: masks and
/// salts from OS randomness; seeded only by the fixture commands).
pub fn prove_plan(
    p: &Profile,
    config: &DirectConfig,
    tree: &impl Merkle,
    spends: &[Spend],
    plan: Plan,
) -> Result<Consolidated> {
    let (sk, pos) = (spends[0].sk, spends[0].pos);
    let asset = pos.asset();
    let out = plan.out;
    let w = ConsolidateWitness::<N_IN, 1> {
        asset,
        root: tree.root(),
        sk,
        inputs: plan.inputs,
        outputs: [out],
        ctx: plan.ctx.limbs(),
        scope: scope(plan.ctx.chain_id, &plan.ctx.pool),
    };
    let (proof, pv) = prove_consolidate_with_config(config, p, &w);
    if !verify_consolidate::<N_IN, 1>(p, &proof, &pv) {
        bail!("the proof does not verify (bad witness?)");
    }
    let v = Verifier::consolidate(p);
    let cd = encode_proof(&v.shape, &proof);
    v.verify(&cd, &pv)
        .map_err(|e| anyhow!("flat EVM verifier rejects the proof: {e:?}"))?;
    let merged = NoteFile {
        sk,
        owner: out.owner(&sk),
        note: Some((pos, out.shares)),
        pending: None,
        deposit_hint: None,
    };
    Ok(Consolidated {
        proved: Proved { pv, proof: cd },
        merged,
        ctx: plan.ctx,
        memo: plan.memo,
        hint: plan.hint,
    })
}

/// Proves `inputs` into one note of their key holding their sum, bound to `ctx`, under `config`,
/// with `rng` as in [`plan`] without words.
pub fn prove_consolidation(
    p: &Profile,
    config: &DirectConfig,
    tree: &impl Merkle,
    inputs: &[Spend],
    ctx: &TransactCtx,
    rng: &mut StdRng,
) -> Result<Consolidated> {
    let plan = plan(tree, inputs, ctx, None, None, rng)?;
    prove_plan(p, config, tree, inputs, plan)
}

/// ABI calldata of `SealPool.consolidate(bytes, uint256[93], address, bytes32, uint256)`.
pub fn consolidate_calldata(proved: &Proved, c: &TransactCtx) -> Vec<u8> {
    let mut cd = keccak(CONSOLIDATE_SIG.as_bytes())[..4].to_vec();
    cd.extend_from_slice(&u_word(32 * CONSOLIDATE_HEAD_WORDS as u128));
    for x in &proved.pv {
        cd.extend_from_slice(&u_word(x.as_canonical_u32() as u128));
    }
    cd.extend_from_slice(&addr_word(&c.relayer));
    cd.extend_from_slice(&c.memo_hash);
    cd.extend_from_slice(&c.hint);
    cd.extend_from_slice(&u_word(c.expiry as u128));
    append_bytes(&mut cd, &proved.proof);
    cd
}

/// The consolidation as JSON: statement, ctx, public values, proof and (with `calldata`) the
/// pool calldata.
pub fn consolidated_json(
    c: &Consolidated,
    ctx: &TransactCtx,
    extra: &str,
    calldata: bool,
) -> Result<String> {
    let pv = &c.proved.pv;
    let (pos, shares) = c
        .merged
        .note
        .ok_or_else(|| anyhow!("merged note without a position"))?;
    let mut j = String::from("{\n");
    j.push_str(extra);
    let _ = writeln!(j, "  \"position\": \"{}\",", hex(&pos.word()));
    let _ = writeln!(j, "  \"root\": \"{}\",", pv_digest(pv, PV_ROOT));
    let nfs: Vec<String> = (0..N_IN)
        .map(|i| format!("\"{}\"", pv_digest(pv, PV_NF + DIGEST_LEN * i)))
        .collect();
    let _ = writeln!(j, "  \"nf\": [{}],", nfs.join(", "));
    let _ = writeln!(j, "  \"cm\": \"{}\",", pv_digest(pv, PV_CM_OUT));
    let _ = writeln!(j, "  \"shares\": \"{shares}\",");
    let _ = writeln!(j, "  \"chainId\": {},", ctx.chain_id);
    let _ = writeln!(j, "  \"pool\": \"{}\",", hex(&ctx.pool));
    let _ = writeln!(j, "  \"relayer\": \"{}\",", hex(&ctx.relayer));
    let _ = writeln!(j, "  \"memoHash\": \"{}\",", hex(&ctx.memo_hash));
    let _ = writeln!(j, "  \"hint\": \"{}\",", hex(&ctx.hint));
    let _ = writeln!(j, "  \"expiry\": {},", ctx.expiry);
    let _ = writeln!(j, "  \"pv\": [{}],", fe_list(pv));
    if calldata {
        let _ = writeln!(j, "  \"proof\": \"{}\",", hex(&c.proved.proof));
        let _ = writeln!(j, "  \"method\": \"consolidate\",");
        let _ = writeln!(
            j,
            "  \"calldata\": \"{}\"",
            hex(&consolidate_calldata(&c.proved, ctx))
        );
    } else {
        let _ = writeln!(j, "  \"proof\": \"{}\"", hex(&c.proved.proof));
    }
    j.push_str("}\n");
    Ok(j)
}

/// A consolidation request: the inputs of `seal-stark consolidate` (SPEC §6).
pub struct ConsolidateRequest {
    pub inputs: Vec<NoteFile>,
    /// The leaf index of each input (SPEC §1.5: the nullifier binds it).
    pub indices: Vec<u32>,
    /// The pool's leaves under the root to prove against, or the root and the inputs' paths.
    pub membership: Membership,
    pub ctx: TransactCtx,
    /// The memo whose keccak256 is `ctx.memo_hash`, delivered off chain (SPEC §4.13), if given.
    pub memo: Option<Vec<u8>>,
    /// The account of the recovery words: the merged note and the hint derive from them.
    pub words: Option<PoolAccount>,
}

/// The JSON witness of a consolidation (`seal-stark consolidate --witness`, `proveConsolidate`): as
/// for transact ([`crate::transact`]), with the flags of `seal-stark consolidate` only (a
/// consolidation binds no recipient, fee or action), and `words`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConsolidateJson {
    #[serde(rename = "in")]
    inputs: Vec<NoteJson>,
    in_index: Vec<u32>,
    leaves: Option<Vec<String>>,
    root: Option<String>,
    paths: Option<Vec<Vec<String>>>,
    chain_id: u64,
    pool: String,
    relayer: Option<String>,
    memo: Option<String>,
    memo_hash: Option<String>,
    hint: Option<String>,
    expiry: u64,
    words: Option<String>,
}

impl ConsolidateRequest {
    /// The request of a JSON witness.
    pub fn from_json(s: &str) -> Result<Self> {
        let j: ConsolidateJson = serde_json::from_str(s).context("consolidate witness JSON")?;
        let (memo, memo_hash) = memo::from_witness(j.memo.as_deref(), j.memo_hash.as_deref())?;
        let pool = addr(&j.pool)?;
        let words = j
            .words
            .as_deref()
            .map(|w| pool_account(w, j.chain_id, pool))
            .transpose()?;
        Ok(ConsolidateRequest {
            membership: Membership::from_witness(j.leaves, j.root, j.paths, &j.in_index)?,
            indices: j.in_index,
            inputs: j
                .inputs
                .iter()
                .map(NoteFile::from_json)
                .collect::<Result<_>>()?,
            ctx: TransactCtx {
                chain_id: j.chain_id,
                pool,
                recipient: [0; 20],
                relayer: opt_addr(j.relayer.as_deref())?,
                fee: 0,
                action_hash: [0; 32],
                memo_hash,
                hint: crate::codec::opt_word(j.hint.as_deref())?,
                expiry: j.expiry,
            },
            memo,
            words,
        })
    }
}

/// Proves `req` under `config` (`Profile::config` outside fixtures), with `rng` as in [`plan`].
pub fn consolidate(
    p: &Profile,
    config: &DirectConfig,
    req: &ConsolidateRequest,
    rng: &mut StdRng,
) -> Result<Consolidated> {
    let inputs = Spend::all(&req.inputs, &req.indices, &req.membership)?;
    let plan = plan(
        &req.membership,
        &inputs,
        &req.ctx,
        req.memo.as_deref(),
        req.words.as_ref(),
        rng,
    )?;
    prove_plan(p, config, &req.membership, &inputs, plan)
}

#[cfg(test)]
mod tests {
    use super::*;
    use p3_field::PrimeCharacteristicRing;

    use crate::notes::Position;
    use seal_core::F;
    use seal_core::note::{Owner, Sk, pk, random_sk};

    /// The consolidate selector and the head of its calldata.
    #[test]
    fn consolidate_calldata_layout() {
        let proved = Proved {
            pv: vec![F::ONE; PV_LEN],
            proof: vec![0xab; 33],
        };
        let ctx = TransactCtx {
            chain_id: 1,
            pool: [1; 20],
            recipient: [0; 20],
            relayer: [2; 20],
            fee: 0,
            action_hash: [0; 32],
            memo_hash: [3; 32],
            hint: [0; 32],
            expiry: 7,
        };
        let cd = consolidate_calldata(&proved, &ctx);
        assert_eq!(cd[..4], keccak(CONSOLIDATE_SIG.as_bytes())[..4]);
        assert_eq!(cd.len(), 4 + 32 * (CONSOLIDATE_HEAD_WORDS + 1) + 64);
        assert_eq!(
            cd[4 + 30..4 + 32],
            (32 * CONSOLIDATE_HEAD_WORDS as u16).to_be_bytes()
        );
        assert_eq!(
            cd[4 + 32 * (PV_LEN + 1) + 12..4 + 32 * (PV_LEN + 2)],
            [2u8; 20]
        );
    }

    /// Inputs of two keys, two positions or one note twice are refused before proving.
    #[test]
    fn inputs_are_checked() {
        let mut rng = crate::tests_rng::seeded(1);
        let (a, b) = (random_sk(&mut rng), random_sk(&mut rng));
        let pos = Position {
            token: [1; 20],
            mode: 0,
        };
        let s = |sk: Sk, pos: Position, index: u32, rng: &mut StdRng| Spend {
            sk,
            owner: Owner::new(pk(&sk), rng),
            pos,
            shares: 5,
            index,
            pending: None,
        };
        let ctx = TransactCtx {
            chain_id: 1,
            pool: [1; 20],
            recipient: [0; 20],
            relayer: [0; 20],
            fee: 0,
            action_hash: [0; 32],
            memo_hash: [0; 32],
            hint: [0; 32],
            expiry: 1,
        };
        let (x, y) = (s(a, pos, 0, &mut rng), s(a, pos, 1, &mut rng));
        assert_eq!(check_inputs(&[x, y], &ctx).unwrap(), 10);
        assert!(check_inputs(&[], &ctx).is_err());
        assert!(check_inputs(&[x, x], &ctx).is_err());
        assert!(check_inputs(&[x, s(b, pos, 2, &mut rng)], &ctx).is_err());
        let other = Position {
            token: [2; 20],
            mode: 0,
        };
        assert!(check_inputs(&[x, s(a, other, 2, &mut rng)], &ctx).is_err());
        assert!(check_inputs(&[x], &TransactCtx { fee: 1, ..ctx }).is_err());
    }
}
