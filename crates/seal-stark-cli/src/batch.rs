//! The batch path (docs/SPEC.md §A, §B): `TransactAir<2, 3>` client proofs bound to the batch
//! tag, their aggregation into one root proof, and the forge fixture.
//!
//! * `seal-stark batch-note --token A [--mode 0|1] --shares N [--out FILE]`: a fresh key and
//!   precommitment (OS randomness); prints `pre` for `SealPool.deposit`. Keep the file secret.
//! * `seal-stark batch-prove --note F [--note2 F] --leaves FILE --chain-id N --pool A [...] --out FILE`:
//!   a batch client proof (masks and salts from OS randomness) spending one or two notes; writes
//!   the proof (postcard) and `FILE.json` (the slot's `SealPool.BatchSlot` side data).
//! * `seal-stark batch-check --proof F --chain-id N --pool A --expiry T [...]`: the relayer's
//!   admission check of one batch client proof; prints its two nullifiers.
//! * `seal-stark aggregate --out DIR [--slots 16] [--key K] FILE...`: one root proof of 1..16
//!   client proofs, padded.
//! * `seal-stark batch-fixture-transact --chain-id N --pool A [--slots 8|16] [--out DIR]`: the seeded forge fixture
//!   (never use its notes for funds).

use seal_core::domains::BATCH_ACTION_HASH;
use std::fmt::Write as _;
use std::num::NonZeroUsize;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, anyhow, bail};
use p3_field::PrimeField32;
use rand::SeedableRng;
use rand::rngs::StdRng;
use rayon::ThreadPoolBuilder;
use seal_agg::batch::{Aggregator, Batch, BatchParams, P100_BATCH, ProvedBatch, Stats, TEST_BATCH};
use seal_agg::cfg::InnerCfg;
use seal_agg::child::{Child, ClientProof, Transact};
use seal_agg::evm::{RootKey, Trace as RootTrace, Verifier as RootVerifier, encode_root};
use seal_client::codec::{addr, digest, digest_hex, fe_list, hex, keccak, pv_digest};
use seal_client::memo::MEMO_BYTES;
use seal_client::notes::Position;
use seal_client::transact::{DIGEST_LEN, PV_CM_OUT, PV_NF, PV_ROOT};
use seal_core::EF;
use seal_core::hash::Digest;
use seal_core::note::{Note, Owner, Sk, pk, random_digest, random_sk};
use seal_core::statement::{TransactCtx, scope};
use seal_core::trace::transact::{Input, Output, TransactWitness};
use seal_core::tree::Tree;

use crate::args::Args;
use crate::codec::{
    ef_json, emit, json_elems, json_field, json_req, read, read_bytes, read_leaf_list, write,
};
use crate::proof_args::ctx_and_memo;

type Witness = TransactWitness<2, 3>;

/// The slot capacity of the deployed batch root verifier (`RootVerifierTransact16P100`).
pub(crate) const DEPLOYED_SLOTS: usize = 16;
/// Expiry of a batch slot's ctx when `--expiry` is absent.
pub(crate) const DEFAULT_EXPIRY: &str = "4000000000";
/// Seeds of the batch fixture: the keys and blindings, client proof k (`CLIENT_SEEDS + k`),
/// and the padding proof.
const FIXTURE_SEED: u64 = 0xb47c_0004;
const CLIENT_SEEDS: u64 = 3000;
const PADDING_SEED: u64 = 4000;
/// The 8-slot fixture is Rust-only (the contracts verify the 16-slot key alone).
const OUT_FIXTURE8: &str = "seal-agg/testdata/batch8";

pub(crate) fn params(a: &Args) -> Result<BatchParams> {
    Ok(match a.get("--params").unwrap_or("p100") {
        "p100" => P100_BATCH,
        "test" => TEST_BATCH,
        x => bail!("--params {x}: expected p100 or test"),
    })
}

/// Install the batch command's worker limit before any proofs start (SPEC §B.5).
pub(crate) fn configure_threads(a: &Args) -> Result<()> {
    if a.has("--threads") {
        let threads: NonZeroUsize = a.num("--threads", None)?;
        ThreadPoolBuilder::new()
            .num_threads(threads.get())
            .build_global()
            .context("configure proving threads")?;
    }
    Ok(())
}

/// A note of a position and its spending key (SPEC §1).
pub(crate) struct KeyedNote {
    pub sk: Sk,
    pub pos: Position,
    pub note: Note,
}

impl KeyedNote {
    pub fn new(sk: Sk, pos: Position, shares: u128, rng: &mut StdRng) -> Self {
        let note = Note {
            asset: pos.asset(),
            shares,
            owner: Owner::new(pk(&sk), rng),
        };
        KeyedNote { sk, pos, note }
    }

    fn json(&self) -> String {
        format!(
            "{{\n  \"sk\": [{}],\n  \"blind\": [{}],\n  \"token\": \"{}\",\n  \"mode\": {},\n  \"shares\": \"{}\",\n  \"pre\": \"{}\",\n  \"commitment\": \"{}\"\n}}\n",
            fe_list(&self.sk),
            fe_list(&self.note.owner.blind),
            hex(&self.pos.token),
            self.pos.mode,
            self.note.shares,
            digest_hex(&self.note.owner.pre()),
            digest_hex(&self.note.commitment())
        )
    }

    fn read(path: &str) -> Result<Self> {
        let j = read(path)?;
        if json_field(&j, "position").is_some() {
            let f = seal_client::notes::NoteFile::parse(&j)?;
            let (pos, shares) = f.note.context("funded note required")?;
            if f.pending.is_some() {
                bail!("batch wallet currently accepts ordinary notes");
            }
            return Ok(Self {
                sk: f.sk,
                pos,
                note: Note {
                    asset: pos.asset(),
                    shares,
                    owner: f.owner,
                },
            });
        }
        let sk: Sk = json_elems(&j, "sk")?;
        let blind = json_elems(&j, "blind")?;
        let token = addr(json_req(&j, "token")?)?;
        let mode: u8 = json_req(&j, "mode")?.parse().context("mode")?;
        if mode > 1 {
            bail!("mode must be 0 or 1");
        }
        let pos = Position { token, mode };
        let shares: u128 = json_req(&j, "shares")?.parse().context("shares")?;
        let note = Note {
            asset: pos.asset(),
            shares,
            owner: Owner { pk: pk(&sk), blind },
        };
        Ok(KeyedNote { sk, pos, note })
    }
}

/// What a slot proves: spend `inputs` (1 or 2 notes of one position, with their tree indices),
/// pay `pay` to a precommitment, pay the relayer's private fee note `fee_note` (SPEC §7.3),
/// take `public_out` out of the pool, keep the change for the first input's owner. Outputs:
/// `[pay, change, fee note or zero note]`, or `[change, zero note, zero note]` without `pay`.
pub(crate) struct Slot<'a> {
    pub inputs: Vec<(&'a KeyedNote, u32)>,
    pub pay: Option<(Digest, u128)>,
    pub fee_note: Option<(Digest, u128)>,
    pub public_out: u128,
    pub ctx: TransactCtx,
}

pub(crate) fn witness(tree: &Tree, s: &Slot, rng: &mut StdRng) -> Result<Witness> {
    Ok(witness_with_change(tree, s, rng)?.0)
}

fn witness_with_change(tree: &Tree, s: &Slot, rng: &mut StdRng) -> Result<(Witness, KeyedNote)> {
    let (first, _) = *s.inputs.first().ok_or_else(|| anyhow!("no input"))?;
    if s.inputs.len() > 2
        || s.inputs
            .iter()
            .any(|(k, _)| k.note.asset != first.note.asset)
    {
        bail!("one or two notes of one position");
    }
    let total = s.inputs.iter().try_fold(0u128, |sum, (k, _)| {
        sum.checked_add(k.note.shares)
            .context("input shares overflow")
    })?;
    let change = total
        .checked_sub(s.pay.map_or(0, |p| p.1))
        .and_then(|n| n.checked_sub(s.fee_note.map_or(0, |f| f.1)))
        .and_then(|n| n.checked_sub(s.public_out))
        .context("inputs do not cover payment, private fee and public output")?;
    let mut ins = s.inputs.iter().map(|(k, i)| {
        if tree.leaf(*i as usize) != Some(&k.note.commitment()) {
            return Err(anyhow!("note is not leaf {i}"));
        }
        Ok(Input::Note {
            note: k.note,
            sk: k.sk,
            index: *i,
            path: Box::new(tree.path(*i)),
        })
    });
    let in0 = ins.next().unwrap()?;
    let in1 = match ins.next() {
        Some(x) => x?,
        None => Input::Dummy {
            sk: first.sk,
            rho: random_digest(rng),
        },
    };
    let mine = |rng: &mut StdRng| Owner::new(pk(&first.sk), rng).pre();
    let change_note = KeyedNote::new(first.sk, first.pos, change, rng);
    let change = Output {
        pre: change_note.note.owner.pre(),
        shares: change,
    };
    let zero = |rng: &mut StdRng| Output {
        pre: mine(rng),
        shares: 0,
    };
    let outputs = match (s.pay, s.fee_note) {
        (Some((pre, shares)), None) => [Output { pre, shares }, change, zero(rng)],
        (Some((pre, shares)), Some((fee_pre, fee))) => [
            Output { pre, shares },
            change,
            Output {
                pre: fee_pre,
                shares: fee,
            },
        ],
        (None, None) => [change, zero(rng), zero(rng)],
        (None, Some(_)) => bail!("a fee note goes with a payment (output 2)"),
    };
    Ok((
        TransactWitness {
            asset: first.note.asset,
            root: tree.root(),
            inputs: [in0, in1],
            outputs,
            public_out: s.public_out,
            ctx: s.ctx.limbs(),
            scope: scope(s.ctx.chain_id, &s.ctx.pool),
            refund: false,
        },
        change_note,
    ))
}

/// The slot's side data as `BatchSettlement.settle` takes it (`SealPool.BatchSlot`), as JSON.
pub(crate) fn meta_json(c: &TransactCtx) -> String {
    format!(
        "{{\"recipient\": \"{}\", \"relayer\": \"{}\", \"fee\": {}, \"memoHash\": \"{}\", \"hint\": \"{}\", \"expiry\": {}}}",
        hex(&c.recipient),
        hex(&c.relayer),
        c.fee,
        hex(&c.memo_hash),
        hex(&c.hint),
        c.expiry
    )
}

/// `seal-stark batch-note [--token A] [--mode 0|1] --shares N [--out FILE]`.
pub fn note(a: &Args) -> Result<()> {
    let mut rng: StdRng = rand::make_rng();
    let pos = a.position()?;
    let shares: u128 = a.num("--shares", None)?;
    let sk = random_sk(&mut rng);
    let k = KeyedNote::new(sk, pos, shares, &mut rng);
    emit(a, &k.json(), |_| digest_hex(&k.note.owner.pre()))
}

fn load_inputs(a: &Args) -> Result<(Tree, Vec<KeyedNote>, Vec<u32>)> {
    let tree = read_leaf_list(a.req("--leaves")?)?;
    let mut notes = vec![KeyedNote::read(a.req("--note")?)?];
    if let Some(f) = a.get("--note2") {
        notes.push(KeyedNote::read(f)?);
    }
    let mut used = Vec::new();
    for k in &notes {
        let cm = k.note.commitment();
        let i = (0..tree.len() as u32)
            .find(|i| tree.leaf(*i as usize) == Some(&cm) && !used.contains(i))
            .ok_or_else(|| anyhow!("note {} is not in the leaves", digest_hex(&cm)))?;
        used.push(i);
    }
    if a.has("--position") && notes[0].pos != a.position()? {
        bail!("note position differs from quote");
    }
    Ok((tree, notes, used))
}

/// Compute the stable, scoped real nullifiers supplied once to reserve a withdrawal.
pub fn inputs(a: &Args) -> Result<()> {
    let (_, notes, indices) = load_inputs(a)?;
    let scope = scope(a.num("--chain-id", None)?, &addr(a.req("--pool")?)?);
    for (k, i) in notes.iter().zip(indices) {
        println!(
            "{}",
            digest_hex(&seal_core::note::nullifier(
                &k.sk,
                &k.note.commitment(),
                i,
                &scope
            ))
        );
    }
    Ok(())
}

/// `seal-stark batch-prove --note F [--note2 F] --leaves FILE --chain-id N --pool A [--recipient A]
/// [--relayer A] [--fee N] [--public-out N] [--pay-pre HEX --pay N] [--memo-hash HEX]
/// [--expiry T] [--params p100|test] --out FILE`. `leaves` holds the pool's leaves in order, one
/// hex digest per line. Masks and salts come from OS randomness.
pub fn prove(a: &Args) -> Result<()> {
    let p = params(a)?;
    let out = a.req("--out")?;
    let (tree, notes, indices) = load_inputs(a)?;
    let inputs = notes.iter().zip(indices).collect();
    let pay = match (a.get("--pay-pre"), a.get("--pay")) {
        (Some(pre), Some(n)) => Some((digest(pre)?, n.parse().context("--pay")?)),
        (None, None) => None,
        _ => bail!("--pay-pre and --pay go together"),
    };
    let fee_note = match (a.get("--fee-pre"), a.get("--fee-shares")) {
        (Some(pre), Some(n)) => Some((digest(pre)?, n.parse().context("--fee-shares")?)),
        (None, None) => None,
        _ => bail!("--fee-pre and --fee-shares go together"),
    };
    if a.get("--action-hash").is_some() {
        bail!("a batch slot's action hash is the batch tag");
    }
    let (mut ctx, _) = ctx_and_memo(a, true, Some(DEFAULT_EXPIRY))?;
    bind_batch(&mut ctx);
    let public_out: u128 = a.num("--public-out", Some("0"))?;
    batch_rules(&ctx, public_out, notes[0].pos.mode)?;
    let mut rng: StdRng = rand::make_rng();
    let (w, change) = witness_with_change(
        &tree,
        &Slot {
            inputs,
            pay,
            fee_note,
            public_out,
            ctx,
        },
        &mut rng,
    )?;
    if change.note.shares > 0 && !a.has("--change-out") {
        bail!("save the private change note with --change-out FILE");
    }
    let c = Transact::prove_client(&p, &w);
    if !Transact::verify_client(&p, &c) {
        bail!("batch client proof does not verify");
    }
    if let Some(path) = a.get("--change-out") {
        let recovery = seal_client::notes::NoteFile {
            sk: change.sk,
            owner: change.note.owner,
            note: Some((change.pos, change.note.shares)),
            pending: None,
            deposit_hint: None,
        };
        write(path, recovery.json())?;
    }
    write_slot(out, &c, &ctx)?;
    let d = |at: usize| pv_digest(&c.pv, at);
    println!(
        "wrote {out}: root {}, nf {} {}",
        d(PV_ROOT),
        d(PV_NF),
        d(PV_NF + DIGEST_LEN)
    );
    Ok(())
}

/// Binds a batch slot's context to the batch tag: `actionHash = BATCH_TAG` (SPEC §B.4).
pub(crate) fn bind_batch(ctx: &mut TransactCtx) {
    ctx.action_hash = BATCH_ACTION_HASH;
}

/// The pool's static batch rules for one slot of position mode `mode` (SPEC §B.4): any of these
/// reverts the whole batch in `SealPool.settleVerified`, so a slot that breaks one is never
/// proved or admitted.
pub(crate) fn batch_rules(ctx: &TransactCtx, public_out: u128, mode: u8) -> Result<()> {
    if public_out == 0 && ctx.fee != 0 {
        bail!("a public fee is paid out of the public output: --public-out is 0");
    }
    if ctx.fee != 0 && ctx.relayer == [0; 20] {
        bail!("a public fee needs a relayer address");
    }
    if mode == 0 && ctx.fee > public_out {
        bail!("the fee exceeds the public output");
    }
    if public_out != 0 && ctx.recipient == [0; 20] && !(mode == 0 && public_out == ctx.fee) {
        bail!("a public output needs a recipient, unless all of an idle output is the fee");
    }
    Ok(())
}

/// The relayer's admission check of a batch client proof: the P100_BATCH proof verifies, its
/// context is the quoted terms with `actionHash = BATCH_TAG` on this deployment, and the slot
/// keeps the pool's static batch rules. Prints the two nullifiers from the verified statement.
pub fn check(a: &Args) -> Result<()> {
    let proof = ClientProof::<Transact>::from_bytes(&read_bytes(a.req("--proof")?)?)?;
    if proof.pv.len() != Transact::SLOT_PV || !Transact::verify_client(&P100_BATCH, &proof) {
        bail!("invalid P100 batch client proof");
    }
    let (mut ctx, _) = ctx_and_memo(a, true, None)?;
    if a.get("--action-hash").is_some() {
        bail!("a batch slot's action hash is the batch tag");
    }
    bind_batch(&mut ctx);
    check_terms(a, &proof.pv, &ctx)?;
    let public_out: u128 = a.num("--public-out", Some("0"))?;
    if public_out == 0 && proof.pv[48..54].iter().any(|v| v.as_canonical_u32() != 0) {
        bail!("a public asset without a public output");
    }
    if proof.pv[PV_NF..PV_NF + DIGEST_LEN] == proof.pv[PV_NF + DIGEST_LEN..PV_NF + 2 * DIGEST_LEN] {
        bail!("the two nullifiers are equal");
    }
    batch_rules(&ctx, public_out, a.position()?.mode)?;
    println!(
        "{} {}",
        pv_digest(&proof.pv, PV_NF),
        pv_digest(&proof.pv, PV_NF + DIGEST_LEN)
    );
    Ok(())
}

pub fn check_direct(a: &Args) -> Result<()> {
    let file = read(a.req("--proof")?)?;
    let pv = json_elems::<124>(&file, "pv")?.to_vec();
    let proof = seal_client::codec::unhex(json_req(&file, "proof")?)?;
    let (ctx, _) = ctx_and_memo(a, true, None)?;
    seal_core::evm::Verifier::transact(&seal_core::config::P100T)
        .verify(&proof, &pv)
        .map_err(|e| anyhow!("invalid direct proof: {e:?}"))?;
    check_terms(a, &pv, &ctx)?;
    println!(
        "{} {}",
        pv_digest(&pv, PV_NF),
        pv_digest(&pv, PV_NF + DIGEST_LEN)
    );
    let proved = seal_client::transact::Proved { pv, proof };
    let (_, calldata) = seal_client::transact::pool_calldata(&proved, &ctx);
    println!("{}", hex(&calldata));
    Ok(())
}

fn check_terms(a: &Args, pv: &[seal_core::F], ctx: &TransactCtx) -> Result<()> {
    if pv[62..70] != ctx.limbs() || pv[70..75] != scope(ctx.chain_id, &ctx.pool) {
        bail!("proof does not match the quote context or deployment");
    }
    let position = a.position()?;
    let public_out: u128 = a.num("--public-out", Some("0"))?;
    if pv[54..62] != seal_core::note::share_limbs(public_out) {
        bail!("public output differs from request");
    }
    if public_out > 0 && pv[48..54] != position.asset() {
        bail!("withdrawal position differs from quote");
    }
    if a.has("--fee-pre") || a.has("--fee-shares") {
        let pre = digest(a.req("--fee-pre")?)?;
        let fee: u128 = a.num("--fee-shares", None)?;
        if pv[40..48] != seal_core::note::commitment(&pre, &position.asset(), fee) {
            bail!("private fee commitment differs from quote");
        }
    }
    Ok(())
}

/// Writes a batch client proof to `out` (postcard) and its side data (`SealPool.BatchSlot`) to
/// `out.json`, as `batch-prove` does.
pub(crate) fn write_slot(out: &str, c: &ClientProof<Transact>, ctx: &TransactCtx) -> Result<()> {
    write(out, c.to_bytes())?;
    let d = |at: usize| pv_digest(&c.pv, at);
    let j = format!(
        "{{\n  \"meta\": {},\n  \"root\": \"{}\",\n  \"nf\": [\"{}\", \"{}\"],\n  \"cm\": [\"{}\", \"{}\", \"{}\"]\n}}\n",
        meta_json(ctx),
        d(PV_ROOT),
        d(PV_NF),
        d(PV_NF + DIGEST_LEN),
        d(PV_CM_OUT),
        d(PV_CM_OUT + DIGEST_LEN),
        d(PV_CM_OUT + 2 * DIGEST_LEN)
    );
    write(format!("{out}.json"), j)
}

/// The root proof as the packed calldata of RootVerifier, accepted by the flat EVM verifier
/// (the Rust mirror of the Solidity root verifier) against the batch digest. With `key_file`,
/// the root key must equal that file's (the key the deployed verifier was generated from).
pub(crate) fn root_calldata(
    key: RootKey,
    b: &Batch,
    key_file: Option<&str>,
    paths_out: Option<&Path>,
) -> Result<(Vec<u8>, RootTrace)> {
    if let Some(kf) = key_file
        && read_bytes(kf)? != key.to_bytes()
    {
        bail!("the root key differs from {kf}: the verifier generated from it rejects this proof");
    }
    let calldata = encode_root(&key, &b.proof);
    let fv = RootVerifier::new(key);
    let tr = if let Some(out) = paths_out {
        let (tr, paths) = fv
            .verify_with_paths(&calldata, &b.digest)
            .map_err(|e| anyhow!("invalid aggregate: {e:?}"))?;
        write_paths(out, paths)?;
        tr
    } else {
        fv.verify(&calldata, &b.digest)
            .map_err(|e| anyhow!("invalid aggregate: {e:?}"))?
    };
    Ok((calldata, tr))
}

/// Writes `root.calldata` (the packed calldata of RootVerifier, checked by the flat EVM
/// verifier) and returns the JSON body shared by `aggregate` and the fixture.
fn write_batch(
    out: &Path,
    key: RootKey,
    b: &Batch,
    key_file: Option<&str>,
) -> Result<(String, RootTrace)> {
    let paths_out = (b.slots.len() == 16 * b.slot_pv).then_some(out);
    let (calldata, tr) = root_calldata(key, b, key_file, paths_out)?;
    Ok((write_calldata(out, b, &calldata)?, tr))
}

fn statement_digest_bytes(batch: &Batch) -> Vec<u8> {
    batch
        .digest
        .iter()
        .flat_map(|limb| (limb.as_canonical_u32() as u16).to_le_bytes())
        .collect()
}

/// Writes `out/root.calldata` and returns the JSON body of `batch.json`: slot count, digest,
/// slot values and calldata size.
pub(crate) fn write_calldata(out: &Path, b: &Batch, calldata: &[u8]) -> Result<String> {
    write(out.join("root.calldata"), calldata)?;
    let digest_bytes = statement_digest_bytes(b);
    let slots = b.slots.len() / b.slot_pv;
    let mut j = String::new();
    let _ = writeln!(j, "  \"slots\": {slots},");
    let _ = writeln!(j, "  \"digest\": \"{}\",", hex(&digest_bytes));
    let _ = writeln!(j, "  \"digestLimbs\": [{}],", fe_list(&b.digest));
    let rows: Vec<String> = (0..slots)
        .map(|i| format!("    [{}]", fe_list(b.slot(i))))
        .collect();
    let _ = writeln!(j, "  \"slotValues\": [\n{}\n  ],", rows.join(",\n"));
    let _ = writeln!(j, "  \"rootCalldataBytes\": {},", calldata.len());
    Ok(j)
}

pub(crate) fn write_packed_slots(out: &Path, b: &Batch, real: usize) -> Result<()> {
    // The recursive statement uses the same randomly generated padding proof for every
    // inactive slot. Send its row once and let the settlement verifier expand the suffix.
    let rows = (real + usize::from(real < 16)) * b.slot_pv;
    let packed: Vec<u8> = b.slots[..rows]
        .iter()
        .flat_map(|v| {
            let monty = ((u64::from(v.as_canonical_u32()) << 32)
                % u64::from(seal_core::F::ORDER_U32)) as u32;
            monty.to_le_bytes()
        })
        .collect();
    write(out.join("slots.packed"), packed)
}

/// Repack a previously produced aggregate without repeating recursive proving.
pub fn split_root(a: &Args) -> Result<()> {
    let out = PathBuf::from(a.req("--out")?);
    let key = RootKey::from_bytes(&read_bytes(a.req("--key")?)?)?;
    let h = seal_client::codec::word(a.req("--digest")?)?;
    let statement: Vec<_> = h
        .chunks_exact(2)
        .map(|w| seal_core::F::new(u32::from(u16::from_le_bytes([w[0], w[1]]))))
        .collect();
    let (_, paths) = RootVerifier::new(key)
        .verify_with_paths(&read_bytes(a.req("--proof")?)?, &statement)
        .map_err(|e| anyhow!("invalid root: {e:?}"))?;
    write_paths(&out, paths)
}

fn write_paths(out: &Path, paths: seal_agg::evm::verify::PathProof) -> Result<()> {
    write(out.join("root.prefix"), paths.prefix)?;
    write(out.join("root.inputs"), paths.inputs)?;
    write(out.join("root.fri"), paths.fri)
}

/// Timings shared by the batch commands and the batch fixture.
fn seconds_json(stats: &Stats) -> String {
    format!(
        "{{\"setup\": {:.2}, \"levels\": {:.2}, \"K\": {:.2}, \"W\": {:.2}, \"R\": {:.2}}}",
        stats.owners_s,
        stats.levels_s.iter().sum::<f64>(),
        stats.digest_s,
        stats.wrap_s,
        stats.root_s
    )
}

/// `batch.json` of an aggregation: the child, the real slot count, the body of
/// [`write_calldata`] and the timings.
pub(crate) fn batch_json(real: usize, body: &str, stats: &Stats) -> String {
    format!(
        "{{\n  \"child\": \"transact\",\n  \"real\": {real},\n{body}  \"seconds\": {}\n}}\n",
        seconds_json(stats)
    )
}

/// `seal-stark aggregate --out DIR [--slots 16] [--params p100|test] [--key K] FILE...`:
/// aggregate 1..=slots `batch-prove` proofs (postcard `ClientProof<Transact>`), in argument
/// order, into one root proof; the empty slots get one fresh padding proof. Writes
/// `DIR/root.calldata` and `DIR/batch.json`; at 16 slots also `DIR/slots.packed` (the real rows
/// and one padding row, for `BatchSettlement.settle`) and the split paths `DIR/root.prefix`,
/// `DIR/root.inputs` and `DIR/root.fri`. `--out-key FILE` also exports the verified batch’s key
/// for Solidity generation.
pub fn aggregate(a: &Args) -> Result<()> {
    configure_threads(a)?;
    let out = PathBuf::from(a.req("--out")?);
    let p = params(a)?;
    let files = a.positional();
    let slots: usize = a.num("--slots", Some(&DEPLOYED_SLOTS.to_string()))?;
    if slots < 2 || !slots.is_power_of_two() {
        bail!("--slots is a power-of-two circuit capacity, at least 2");
    }
    if files.is_empty() || files.len() > slots {
        bail!("need 1..={slots} proof files");
    }
    let _scratch = crate::scratch::for_batch(a)?;
    let proofs = files
        .iter()
        .map(|f| {
            ClientProof::<Transact>::from_bytes(&read_bytes(f)?).map_err(|e| anyhow!("{f}: {e}"))
        })
        .collect::<Result<Vec<_>>>()?;
    let ProvedBatch {
        batch: b,
        stats,
        verifier,
    } = Aggregator::<Transact>::aggregate_once(
        p,
        slots,
        Transact::padding_proof(&p),
        &proofs,
        &mut |_| {},
        &mut |_| {},
    )
    .map_err(|e| anyhow!("aggregate: {e:?}"))?;
    b.verify::<Transact>(slots, &verifier)
        .map_err(|e| anyhow!("root does not verify: {e}"))?;
    let key = RootKey::new(&verifier, &p.root);
    let export_key = a.get("--out-key").map(|path| (path, key.to_bytes()));
    let (body, _) = write_batch(&out, key, &b, a.get("--key"))?;
    if slots == 16 {
        write_packed_slots(&out, &b, proofs.len())?;
    }
    if let Some((path, bytes)) = export_key {
        write(path, bytes)?;
    }
    write(
        out.join("batch.json"),
        batch_json(proofs.len(), &body, &stats),
    )?;
    crate::scratch::report();
    println!(
        "wrote {}: {} real + {} padding slots",
        out.display(),
        proofs.len(),
        slots - proofs.len()
    );
    Ok(())
}

/// The batch fixture: eight real slots bound to the batch tag under P100_BATCH. With
/// `--slots 16 --out DIR` (the deployed key) it is the forge fixture of the four-transaction
/// route, with the split paths and `root.digest`; `--slots 8` writes the Rust-only 8-slot
/// fixture to `seal-agg/testdata/batch8` by default. Keys, blinds, masks, salts and padding
/// come from fixed seeds: never use these notes for funds.
/// * Deposits 0..2 (ETH) form root A; deposits 2..10 (ETH and `token`) root B.
/// * Slot 0 spends deposits 0 and 1 against root A; slots 1..7 spend against root B. A pool
///   that commits only root A settles slot 0 alone (the other seven are skipped for an unknown
///   root).
pub fn batch_fixture_transact(a: &Args) -> Result<()> {
    let slots: usize = a.num("--slots", Some("8"))?;
    if !matches!(slots, 8 | 16) {
        bail!("batch fixtures require 8 or 16 slots");
    }
    if slots == 16 && !a.has("--out") {
        bail!("the 16-slot fixture requires an explicit --out directory");
    }
    configure_threads(a)?;
    let _scratch = crate::scratch::for_batch(a)?;
    let out = PathBuf::from(a.get("--out").unwrap_or(OUT_FIXTURE8));
    let chain_id: u64 = a.num("--chain-id", None)?;
    let pool = addr(a.req("--pool")?)?;
    let p = params(a)?;
    let mut rng = StdRng::seed_from_u64(FIXTURE_SEED);
    let eth = Position {
        token: [0u8; 20],
        mode: 0,
    };
    let token = Position {
        token: [0x70u8; 20],
        mode: 0,
    };
    const E: u128 = 1_000_000_000_000_000_000; // 1 ether
    const U: u128 = 1_000_000; // one unit of a 6-decimal token
    let owners: Vec<Sk> = (0..9).map(|_| random_sk(&mut rng)).collect();
    // (token, amount, owner) in deposit order.
    let plan: [(Position, u128, usize); 10] = [
        (eth, E / 2, 0),
        (eth, E / 4, 0),
        (eth, 3 * E / 10, 1),
        (eth, E / 5, 2),
        (eth, E / 5, 3),
        (token, 1000 * U, 4),
        (token, 500 * U, 5),
        (token, 100 * U, 5),
        (eth, 2 * E / 5, 6),
        (eth, E / 10, 7),
    ];
    let notes: Vec<KeyedNote> = plan
        .iter()
        .map(|(t, amount, o)| KeyedNote::new(owners[*o], *t, *amount, &mut rng))
        .collect();
    let payee = |rng: &mut StdRng| Owner::new(pk(&owners[8]), rng).pre();
    let (x, y, z, none) = ([0xa1u8; 20], [0xa2u8; 20], [0xa3u8; 20], [0u8; 20]);
    let ctx = |s: usize, recipient: [u8; 20], relayer: [u8; 20], fee: u128| TransactCtx {
        chain_id,
        pool,
        recipient,
        relayer,
        fee,
        action_hash: BATCH_ACTION_HASH,
        // Slot s's memo: MEMO_BYTES bytes of 0x40 + s.
        memo_hash: keccak(&[0x40 + s as u8; MEMO_BYTES]),
        hint: [0; 32],
        expiry: 4_000_000_000,
    };
    let r = |s: usize| [0xe0 + s as u8; 20];
    let n = |i: usize| (&notes[i], i as u32);
    let mut tree = Tree::new();
    let mut proofs = Vec::new();
    let mut metas = Vec::new();
    let fixture_proof = |w: &Witness, seed: u64| {
        let cfg = InnerCfg::with_rngs(
            p.inner,
            StdRng::seed_from_u64(seed),
            StdRng::seed_from_u64(seed ^ 0x5a5a),
        );
        Transact::prove(&cfg, w)
    };
    let mut prove = |tree: &Tree, s: usize, slot: Slot, rng: &mut StdRng| -> Result<()> {
        let w = witness(tree, &slot, rng)?;
        metas.push(meta_json(&slot.ctx));
        proofs.push(fixture_proof(&w, CLIENT_SEEDS + s as u64));
        Ok(())
    };
    for k in &notes[..2] {
        tree.insert(k.note.commitment());
    }
    let root_a = tree.root();
    // Slot 0 (root A): two inputs, withdraw 0.6 ETH, fee 0.001 to relayer X, 0.15 change.
    prove(
        &tree,
        0,
        Slot {
            inputs: vec![n(0), n(1)],
            pay: None,
            fee_note: None,
            public_out: 6 * E / 10,
            ctx: ctx(0, r(0), x, E / 1000),
        },
        &mut rng,
    )?;
    for k in &notes[2..] {
        tree.insert(k.note.commitment());
    }
    let root_b = tree.root();
    let slots_b = [
        // 1: withdraw all 0.3 ETH, relayer X again (one fee transfer for slots 0 and 1).
        Slot {
            inputs: vec![n(2)],
            pay: None,
            fee_note: None,
            public_out: 3 * E / 10,
            ctx: ctx(1, r(1), x, E / 1000),
        },
        // 2: withdraw 0.1 of 0.2 ETH, relayer Y.
        Slot {
            inputs: vec![n(3)],
            pay: None,
            fee_note: None,
            public_out: E / 10,
            ctx: ctx(2, r(2), y, 2 * E / 1000),
        },
        // 3: withdraw 0.2 ETH, fee to relayer Z.
        Slot {
            inputs: vec![n(4)],
            pay: None,
            fee_note: None,
            public_out: E / 5,
            ctx: ctx(3, r(3), z, E / 1000),
        },
        // 4: withdraw 400 of 1000 token units, fee 1 unit to relayer X.
        Slot {
            inputs: vec![n(5)],
            pay: None,
            fee_note: None,
            public_out: 400 * U,
            ctx: ctx(4, r(4), x, U),
        },
        // 5: private token transfer, two inputs: 550 to the payee, 50 change, nothing public.
        Slot {
            inputs: vec![n(6), n(7)],
            pay: Some((payee(&mut rng), 550 * U)),
            fee_note: None,
            public_out: 0,
            ctx: ctx(5, none, none, 0),
        },
        // 6: relayed ETH transfer: 0.3 to the payee, publicOut = fee = 0.001 to relayer X.
        Slot {
            inputs: vec![n(8)],
            pay: Some((payee(&mut rng), 3 * E / 10)),
            fee_note: None,
            public_out: E / 1000,
            ctx: ctx(6, none, x, E / 1000),
        },
        // 7: withdraw 0.1 ETH, relayer Y.
        Slot {
            inputs: vec![n(9)],
            pay: None,
            fee_note: None,
            public_out: E / 10,
            ctx: ctx(7, r(7), y, E / 1000),
        },
    ];
    for (k, s) in slots_b.into_iter().enumerate() {
        prove(&tree, k + 1, s, &mut rng)?;
    }
    let ProvedBatch {
        batch: b, verifier, ..
    } = Aggregator::<Transact>::aggregate_once(
        p,
        slots,
        fixture_proof(
            &Transact::padding_witness(&mut StdRng::seed_from_u64(PADDING_SEED ^ 0xbad0)),
            PADDING_SEED,
        ),
        &proofs,
        &mut |_| {},
        &mut |_| {},
    )
    .map_err(|e| anyhow!("aggregate: {e:?}"))?;
    b.verify::<Transact>(slots, &verifier)
        .map_err(|e| anyhow!("root does not verify: {e}"))?;
    let key = RootKey::new(&verifier, &p.root);
    let key_bytes = key.to_bytes();
    let (body, tr) = write_batch(&out, key, &b, a.get("--key"))?;
    write(out.join("root.key"), key_bytes)?;
    if slots == 16 {
        write(out.join("root.digest"), statement_digest_bytes(&b))?;
    }
    let efs = |xs: &[EF]| xs.iter().map(ef_json).collect::<Vec<_>>().join(", ");
    let deps: Vec<String> = notes
        .iter()
        .map(|k| format!("    {{\"token\": \"{}\", \"mode\": 0, \"amount\": {}, \"pre\": \"{}\", \"commitment\": \"{}\"}}", hex(&k.pos.token), k.note.shares, digest_hex(&k.note.owner.pre()), digest_hex(&k.note.commitment())))
        .collect();
    let mut j = String::new();
    let _ = writeln!(j, "{{");
    let _ = writeln!(
        j,
        "  \"note\": \"seal-stark batch-fixture-transact; TransactAir<2, 3>, {}; seeded (fixture only)\",",
        if p.inner.num_queries == P100_BATCH.inner.num_queries {
            "P100_BATCH"
        } else {
            "TEST_BATCH"
        }
    );
    let _ = writeln!(j, "  \"chainId\": {chain_id},");
    let _ = writeln!(j, "  \"pool\": \"{}\",", hex(&pool));
    let _ = writeln!(j, "  \"token\": \"{}\",", hex(&token.token));
    let _ = writeln!(j, "  \"depositsA\": 2,");
    let _ = writeln!(j, "  \"deposits\": [\n{}\n  ],", deps.join(",\n"));
    let _ = writeln!(j, "  \"rootA\": \"{}\",", digest_hex(&root_a));
    let _ = writeln!(j, "  \"rootB\": \"{}\",", digest_hex(&root_b));
    let _ = writeln!(j, "  \"real\": {},", proofs.len());
    let _ = writeln!(j, "  \"meta\": [\n    {}\n  ],", metas.join(",\n    "));
    j.push_str(&body);
    let _ = writeln!(j, "  \"rootKey\": \"root.key (postcard RootKey)\",");
    let _ = writeln!(j, "  \"lookupAlpha\": {},", efs(&[tr.lookup_alpha]));
    let _ = writeln!(j, "  \"lookupBeta\": {},", efs(&[tr.lookup_beta]));
    let _ = writeln!(j, "  \"alpha\": {},", efs(&[tr.alpha]));
    let _ = writeln!(j, "  \"zeta\": {},", efs(&[tr.zeta]));
    let _ = writeln!(j, "  \"alphaPcs\": {},", efs(&[tr.alpha_pcs]));
    let _ = writeln!(j, "  \"betas\": [{}],", efs(&tr.betas));
    let _ = writeln!(j, "  \"quotients\": [{}],", efs(&tr.quotients));
    let _ = writeln!(
        j,
        "  \"indices\": [{}]",
        tr.indices
            .iter()
            .map(|i| i.to_string())
            .collect::<Vec<_>>()
            .join(",")
    );
    let _ = writeln!(j, "}}");
    write(out.join("batch.json"), j)?;
    println!(
        "wrote {} ({} real slots, root A {}, root B {})",
        out.display(),
        proofs.len(),
        digest_hex(&root_a),
        digest_hex(&root_b)
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ctx(recipient: u8, relayer: u8, fee: u128) -> TransactCtx {
        TransactCtx {
            chain_id: 31337,
            pool: [0x5e; 20],
            recipient: [recipient; 20],
            relayer: [relayer; 20],
            fee,
            action_hash: [0; 32],
            memo_hash: [0; 32],
            hint: [0; 32],
            expiry: 4_000_000_000,
        }
    }

    /// `SealPool.BATCH_TAG`: the tag left-aligned in a zero-padded word.
    #[test]
    fn a_batch_slot_binds_the_batch_tag() {
        let mut c = ctx(1, 2, 3);
        bind_batch(&mut c);
        let n = seal_core::domains::BATCH_TAG.len();
        assert_eq!(n, 10);
        assert_eq!(
            &c.action_hash[..n],
            seal_core::domains::BATCH_TAG.as_bytes()
        );
        assert!(c.action_hash[n..].iter().all(|b| *b == 0));
    }

    /// The static reverts of `SealPool.settleVerified`, as the relayer admits slots.
    #[test]
    fn static_batch_rules() {
        assert!(batch_rules(&ctx(0, 0, 0), 0, 0).is_ok(), "private transfer");
        assert!(batch_rules(&ctx(1, 2, 5), 10, 0).is_ok(), "idle withdrawal");
        assert!(batch_rules(&ctx(1, 2, 5), 10, 1).is_ok(), "Aave withdrawal");
        assert!(
            batch_rules(&ctx(0, 2, 10), 10, 0).is_ok(),
            "idle output all fee"
        );
        assert!(
            batch_rules(&ctx(0, 2, 1), 0, 0).is_err(),
            "fee without output"
        );
        assert!(
            batch_rules(&ctx(1, 0, 5), 10, 0).is_err(),
            "fee without relayer"
        );
        assert!(
            batch_rules(&ctx(1, 2, 11), 10, 0).is_err(),
            "idle fee above output"
        );
        assert!(
            batch_rules(&ctx(0, 2, 5), 10, 0).is_err(),
            "output without recipient"
        );
        assert!(
            batch_rules(&ctx(0, 2, 10), 10, 1).is_err(),
            "Aave output without recipient"
        );
    }
}
