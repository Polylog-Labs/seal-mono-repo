//! seal-wasm: the transact and consolidate provers of `seal-core` in the browser (docs/SPEC.md
//! §7). A thin layer over `seal_client`: it takes the JSON witness of `seal-stark transact
//! --witness` / `seal-stark consolidate --witness` and returns the proof JSON of `--out`, plus the
//! public values and the output note. Profile P100T, the profile of the deployed verifiers.
//!
//! `proveBatch` proves the same transact witness as a batch slot (docs/SPEC.md §A.1): a client
//! proof of `seal_agg` under `P100_BATCH.inner` (Poseidon1, blowup 2^9, 22 queries, 16-bit proof
//! of work) whose context binds `actionHash = BATCH_TAG`. Its `proof` is the postcard
//! `ClientProof` bytes `seal-stark batch-prove` writes, which `seal-stark batch-check` and
//! `seal-stark aggregate` read; `verifyBatch` is their native check.
//!
//! A wallet of 24 recovery words also gets `depositNote` (a deposit precommitment and its
//! hint) and `rebuild` (its notes from the pool's logs), and passes `words` in its witnesses
//! (SPEC §1.2, §4.13, §4.14).
//!
//! A witness names the pool by its `root` and each input's `paths` (SPEC §7.2), which stay 32
//! siblings per input however large the pool grows (#370), or by every leaf (`leaves`). The
//! client keeps a `PoolTree` of the pool's leaves between proofs and appends only the new ones;
//! `membership` gives the root and paths over any prefix of them, and `sparseMembership` those
//! of a key proof's tree of its own notes (SPEC §4.16).
//!
//! The synchronous helpers (`seal_client::sdk`, SPEC §1.2–§1.7) compute what a client needs
//! before and around a proof, with no proving: `accountPk`, `noteSecret`, `requestPre`,
//! `precommitment`, `pendPre`, `noteCommitment`, `nullifier`, `pendingNullifier` and `scope`;
//! and `verifyTransact` / `verifyConsolidate`, the relayer's native verifier (SPEC §5.7), so a
//! client checks a proof before it submits it.
//!
//! Masks, salts, blindings and dummy nullifiers come from OS randomness: `rand::make_rng` reads
//! `getrandom`, which on `wasm32-unknown-unknown` is `crypto.getRandomValues` (feature
//! `wasm_js`). Single-threaded by default; with the `threads` feature Plonky3's `parallel` runs
//! on a wasm-bindgen-rayon pool that the page starts with `initThreadPool(n)` (SPEC §7.5).

use anyhow::{Context, Result, bail};
use p3_field::PrimeField32;
use rand::rngs::StdRng;
use seal_agg::batch::P100_BATCH;
use seal_agg::cfg::InnerCfg;
use seal_agg::child::{Child, ClientProof, Transact as BatchSlot};
use seal_client::codec::{addr, unhex};
use seal_client::consolidate::{ConsolidateRequest, consolidate, consolidated_json};
use seal_client::membership::{append_hex, sparse_json, tree_json};
use seal_client::memo;
use seal_client::notes::NoteFile;
use seal_client::sdk;
use seal_client::transact::{Proved, TransactRequest, prepare, proved_json, transact};
use seal_client::words::{deposit_note, pool_account, rebuild_json};
use seal_core::config::{DirectConfig, P100T, Profile, ProofMemory};
use seal_core::domains::BATCH_TAG;
use seal_core::evm::VerifyError;
use seal_core::tree::Tree;
use seal_core::verify::{verify_consolidate, verify_transact};
use serde_json::{Map, Value};
use wasm_bindgen::prelude::*;

/// `initThreadPool(n)`: starts `n` Web Workers for rayon (the `threads` build only).
#[cfg(all(feature = "threads", target_arch = "wasm32"))]
pub use wasm_bindgen_rayon::init_thread_pool;

/// The TypeScript types of the witnesses and results (hand-written, `js/types.d.ts`).
#[wasm_bindgen(typescript_custom_section)]
const TS_TYPES: &str = include_str!("../js/types.d.ts");

/// The profile of the deployed verifiers (`TransactVerifierP100T`, `ConsolidateVerifierP100T`;
/// SPEC §5.1, §6.9).
const PROFILE: Profile = P100T;

// The browser worker opts into recomputation on memory-constrained devices. The choice is
// per call, outside the witness, and never changes the statement or the verifier.
fn proof_memory(compact: Option<bool>) -> ProofMemory {
    if compact.unwrap_or(false) {
        ProofMemory::Compact
    } else {
        ProofMemory::Standard
    }
}

fn direct_config(memory: ProofMemory) -> DirectConfig {
    PROFILE.config_with_memory(rand::make_rng(), rand::make_rng(), memory)
}

/// `json` (a proof JSON of `seal-core`) with `publicValues` (the public values as numbers) and
/// each `(key, note)` of `notes` (note files) added.
fn result(json: &str, proved: &Proved, notes: &[(&str, &NoteFile)]) -> Result<String> {
    let mut out: Map<String, Value> = serde_json::from_str(json).context("proof JSON")?;
    let pv = proved
        .pv
        .iter()
        .map(|x| Value::from(x.as_canonical_u32()))
        .collect();
    out.insert("publicValues".into(), Value::Array(pv));
    for (key, note) in notes {
        out.insert(
            (*key).into(),
            serde_json::from_str(&note.json()).context("note JSON")?,
        );
    }
    Ok(Value::Object(out).to_string())
}

/// Proves a transfer or withdraw from a JSON witness.
pub fn prove_transact_json(witness: &str) -> Result<String> {
    prove_transact_with_memory(witness, ProofMemory::Standard)
}

fn prove_transact_with_memory(witness: &str, memory: ProofMemory) -> Result<String> {
    let req = TransactRequest::from_json(witness)?;
    let mut rng: StdRng = rand::make_rng();
    let t = transact(&PROFILE, &direct_config(memory), &req, &mut rng)?;
    let mut notes = vec![("changeNote", &t.change)];
    notes.extend(t.payment.as_ref().map(|f| ("paymentNote", f)));
    notes.extend(t.link.as_ref().map(|f| ("linkNote", f)));
    result(&t.json(), &t.proved, &notes)
}

/// `BATCH_TAG` as an actionHash word: its bytes left-aligned, zero padded (SPEC §A.1).
pub fn batch_tag() -> [u8; 32] {
    let mut word = [0; 32];
    word[..BATCH_TAG.len()].copy_from_slice(BATCH_TAG.as_bytes());
    word
}

/// Proves a transfer or withdraw from a JSON witness as a batch slot: the witness of
/// `prove_transact_json`, with `actionHash = BATCH_TAG` (a witness may give that tag, or no
/// action hash), proved under `P100_BATCH` and checked by its native verifier. The result is the
/// proof JSON of `prove_transact_json` without calldata, `method: "batch"`, and `proof` the
/// postcard `ClientProof` bytes as 0x-hex.
pub fn prove_batch_json(witness: &str) -> Result<String> {
    prove_batch_with_memory(witness, ProofMemory::Standard)
}

fn prove_batch_with_memory(witness: &str, memory: ProofMemory) -> Result<String> {
    let mut req = TransactRequest::from_json(witness)?;
    let tag = batch_tag();
    if req.ctx.action_hash != [0; 32] && req.ctx.action_hash != tag {
        bail!("a batch slot binds the batch tag as its action hash, not another action");
    }
    req.ctx.action_hash = tag;
    let mut rng: StdRng = rand::make_rng();
    let prepared = prepare(&req, &mut rng)?;
    let config =
        InnerCfg::with_memory(P100_BATCH.inner, rand::make_rng(), rand::make_rng(), memory);
    let slot = BatchSlot::prove(&config, &prepared.witness);
    if !BatchSlot::verify_client(&P100_BATCH, &slot) {
        bail!("the batch client proof does not verify (bad witness?)");
    }
    let proved = Proved {
        proof: slot.to_bytes(),
        pv: slot.pv,
    };
    let plan = &prepared.plan;
    let json = proved_json(
        &proved,
        &prepared.pos,
        req.public_out,
        &plan.ctx,
        &memo::json_line(plan.memo.as_deref()),
        false,
    );
    let mut notes = vec![("changeNote", &plan.change)];
    notes.extend(plan.payment.as_ref().map(|f| ("paymentNote", f)));
    notes.extend(plan.link.as_ref().map(|f| ("linkNote", f)));
    let out = result(&json, &proved, &notes)?;
    let mut out: Map<String, Value> = serde_json::from_str(&out).context("proof JSON")?;
    out.insert("method".into(), "batch".into());
    Ok(Value::Object(out).to_string())
}

/// Whether `proof` (0x-hex postcard `ClientProof` bytes) is a batch client proof of exactly
/// `public_values` that `P100_BATCH`'s native verifier accepts; an error only when `proof` is
/// not hex.
pub fn verifies_batch(proof: &str, public_values: &[u32]) -> Result<bool> {
    let bytes = unhex(proof).context("proof")?;
    let Ok(slot) = ClientProof::<BatchSlot>::from_bytes(&bytes) else {
        return Ok(false);
    };
    let same = slot.pv.len() == BatchSlot::SLOT_PV
        && slot
            .pv
            .iter()
            .map(|x| x.as_canonical_u32())
            .eq(public_values.iter().copied());
    Ok(same && BatchSlot::verify_client(&P100_BATCH, &slot))
}

/// Proves a consolidation from a JSON witness.
pub fn prove_consolidate_json(witness: &str) -> Result<String> {
    prove_consolidate_with_memory(witness, ProofMemory::Standard)
}

fn prove_consolidate_with_memory(witness: &str, memory: ProofMemory) -> Result<String> {
    let req = ConsolidateRequest::from_json(witness)?;
    let mut rng: StdRng = rand::make_rng();
    let c = consolidate(&PROFILE, &direct_config(memory), &req, &mut rng)?;
    let json = consolidated_json(&c, &c.ctx, &c.extra(), true)?;
    result(&json, &c.proved, &[("mergedNote", &c.merged)])
}

/// A deposit precommitment of the account of `words` on one pool, with its hint.
pub fn deposit_note_json(words: &str, chain_id: u64, pool: &str) -> Result<String> {
    let a = pool_account(words, chain_id, addr(pool)?)?;
    let mut rng: StdRng = rand::make_rng();
    Ok(deposit_note(&a, &mut rng)?.json())
}

/// The notes of the account of `words` on one pool, rebuilt from a logs JSON text.
pub fn rebuild_account_json(words: &str, chain_id: u64, pool: &str, logs: &str) -> Result<String> {
    rebuild_json(&pool_account(words, chain_id, addr(pool)?)?, logs)
}

/// A JS object of a JSON text, or the error as a JS `Error`.
fn to_js(r: Result<String>) -> Result<JsValue, JsError> {
    let s = r.map_err(|e| JsError::new(&format!("{e:#}")))?;
    js_sys::JSON::parse(&s).map_err(|_| JsError::new("result is not JSON"))
}

/// `proveTransact(witnessJson, compact?)`: a transact proof (P100T) of a `TransactWitness` JSON text.
#[wasm_bindgen(js_name = proveTransact, unchecked_return_type = "TransactResult")]
pub fn prove_transact(
    #[wasm_bindgen(js_name = witnessJson)] witness_json: &str,
    compact: Option<bool>,
) -> Result<JsValue, JsError> {
    to_js(prove_transact_with_memory(
        witness_json,
        proof_memory(compact),
    ))
}

/// `proveBatch(witnessJson, compact?)`: a batch slot (`P100_BATCH`, `actionHash = BATCH_TAG`) of a
/// `TransactWitness` JSON text; `proof` is the postcard `ClientProof` the relayer aggregates.
#[wasm_bindgen(js_name = proveBatch, unchecked_return_type = "BatchSlotResult")]
pub fn prove_batch(
    #[wasm_bindgen(js_name = witnessJson)] witness_json: &str,
    compact: Option<bool>,
) -> Result<JsValue, JsError> {
    to_js(prove_batch_with_memory(witness_json, proof_memory(compact)))
}

/// `proveConsolidate(witnessJson, compact?)`: a consolidation proof (P100T) of a `ConsolidateWitness` JSON
/// text.
#[wasm_bindgen(js_name = proveConsolidate, unchecked_return_type = "ConsolidateResult")]
pub fn prove_consolidate(
    #[wasm_bindgen(js_name = witnessJson)] witness_json: &str,
    compact: Option<bool>,
) -> Result<JsValue, JsError> {
    to_js(prove_consolidate_with_memory(
        witness_json,
        proof_memory(compact),
    ))
}

/// `depositNote(words, chainId, pool)`: a precommitment for a deposit of the account of the 24
/// recovery words `words`: its blinding derives from a fresh deposit nonce, and `depositHint`
/// is the hint to send with the deposit (SPEC §1.2, §4.13).
#[wasm_bindgen(js_name = depositNote, unchecked_return_type = "NoteFile")]
pub fn deposit_note_js(
    words: &str,
    #[wasm_bindgen(js_name = chainId)] chain_id: u64,
    pool: &str,
) -> Result<JsValue, JsError> {
    to_js(deposit_note_json(words, chain_id, pool))
}

/// `rebuild(words, chainId, pool, logsJson)`: the account's notes from its words and the pool's
/// decoded logs (`RebuildLogs`), SPEC §4.14.
#[wasm_bindgen(js_name = rebuild, unchecked_return_type = "Rebuilt")]
pub fn rebuild_js(
    words: &str,
    #[wasm_bindgen(js_name = chainId)] chain_id: u64,
    pool: &str,
    #[wasm_bindgen(js_name = logsJson)] logs_json: &str,
) -> Result<JsValue, JsError> {
    to_js(rebuild_account_json(words, chain_id, pool, logs_json))
}

/// A JS error of a helper's error.
fn js_err(e: anyhow::Error) -> JsError {
    JsError::new(&format!("{e:#}"))
}

/// `new PoolTree()`: the pool's tree, kept between proofs (#370). `append(leaves)` adds the pool's
/// next commitments (hex, in leaf order); `membership(leaves, indices)` gives the root of the
/// tree of the first `leaves` of them and the path of each of `indices`: the `root` and
/// `paths` of a witness (SPEC §7.2), whatever the tree holds after them.
#[wasm_bindgen]
pub struct PoolTree {
    tree: Tree,
}

impl PoolTree {
    /// `append` natively.
    pub fn append_hex(&mut self, leaves: &[String]) -> Result<()> {
        append_hex(&mut self.tree, leaves)
    }

    /// `membership` natively: `{root, paths}` as JSON.
    pub fn membership_json(&self, leaves: u32, indices: &[u32]) -> Result<String> {
        tree_json(&self.tree, leaves, indices)
    }
}

impl Default for PoolTree {
    fn default() -> Self {
        Self::new()
    }
}

#[wasm_bindgen]
impl PoolTree {
    #[wasm_bindgen(constructor)]
    pub fn new() -> PoolTree {
        PoolTree { tree: Tree::new() }
    }

    /// The leaves appended so far.
    #[wasm_bindgen(getter)]
    pub fn length(&self) -> u32 {
        self.tree.len() as u32
    }

    /// Appends the pool's next commitments (0x-hex, in leaf order); a leaf that is not a digest
    /// appends none of them.
    pub fn append(
        &mut self,
        #[wasm_bindgen(unchecked_param_type = "string[]")] leaves: Vec<String>,
    ) -> Result<(), JsError> {
        self.append_hex(&leaves).map_err(js_err)
    }

    /// `{root, paths}`: the root of the tree of the first `leaves` leaves and, in order, the path
    /// of each of `indices` (32 siblings from the leaf up).
    #[wasm_bindgen(unchecked_return_type = "Membership")]
    pub fn membership(
        &self,
        leaves: u32,
        #[wasm_bindgen(unchecked_param_type = "number[]")] indices: Vec<u32>,
    ) -> Result<JsValue, JsError> {
        to_js(self.membership_json(leaves, &indices))
    }
}

/// `sparseMembership(indices, cms)`: `{root, paths}` of the tree that holds only `cms` at
/// `indices` (distinct) and zeros elsewhere, the tree of a statement's key proof (SPEC §4.16).
#[wasm_bindgen(js_name = sparseMembership, unchecked_return_type = "Membership")]
pub fn sparse_membership_js(
    #[wasm_bindgen(unchecked_param_type = "number[]")] indices: Vec<u32>,
    #[wasm_bindgen(unchecked_param_type = "string[]")] cms: Vec<String>,
) -> Result<JsValue, JsError> {
    to_js(sparse_json(&indices, &cms))
}

/// A JS array of canonical field elements.
fn js_elems(xs: &[u32]) -> JsValue {
    xs.iter()
        .map(|&x| JsValue::from(x))
        .collect::<js_sys::Array>()
        .into()
}

/// `accountPk(words)`: `pk` of the account of the 24 recovery words (SPEC §1.2), as hex.
#[wasm_bindgen(js_name = accountPk)]
pub fn account_pk_js(words: &str) -> Result<String, JsError> {
    sdk::account_pk(words).map_err(js_err)
}

/// `noteSecret(words, chainId, pool, kind, nonce, index)`: the 7-element note secret of `kind`
/// (SPEC §1.2): a precommitment's `blind`, or for `payment.rho` a pending payment's `rho`.
/// `nonce` is 16 bytes of hex for `deposit.rho` and `request.rho`, else the action's first
/// nullifier; `index` is the output slot for `output.rho`, the RFQ desk (below 8) for
/// `credit.rho`, else 0.
#[wasm_bindgen(js_name = noteSecret, unchecked_return_type = "number[]")]
pub fn note_secret_js(
    words: &str,
    #[wasm_bindgen(js_name = chainId)] chain_id: u64,
    pool: &str,
    #[wasm_bindgen(unchecked_param_type = "NoteSecretKind")] kind: &str,
    nonce: &str,
    index: u8,
) -> Result<JsValue, JsError> {
    let s = sdk::note_secret(words, chain_id, pool, kind, nonce, index).map_err(js_err)?;
    Ok(js_elems(&s))
}

/// `requestPre(words, chainId, pool, nonce)`: the precommitment a payment request hands to a
/// payer, from its 16-byte request nonce (`request.rho`, SPEC §1.2).
#[wasm_bindgen(js_name = requestPre)]
pub fn request_pre_js(
    words: &str,
    #[wasm_bindgen(js_name = chainId)] chain_id: u64,
    pool: &str,
    nonce: &str,
) -> Result<String, JsError> {
    sdk::request_pre(words, chain_id, pool, nonce).map_err(js_err)
}

/// `precommitment(pk, blind)`: `pre = out(TAG_PRE ‖ pk ‖ blind)` (SPEC §1.4).
#[wasm_bindgen(js_name = precommitment)]
pub fn precommitment_js(
    pk: &str,
    #[wasm_bindgen(unchecked_param_type = "number[]")] blind: Vec<u32>,
) -> Result<String, JsError> {
    sdk::precommitment(pk, &blind).map_err(js_err)
}

/// `pendPre(recipientPk, refundPk, rho)`: a pending payment's precommitment (SPEC §1.7).
#[wasm_bindgen(js_name = pendPre)]
pub fn pend_pre_js(
    #[wasm_bindgen(js_name = recipientPk)] recipient_pk: &str,
    #[wasm_bindgen(js_name = refundPk)] refund_pk: &str,
    #[wasm_bindgen(unchecked_param_type = "number[]")] rho: Vec<u32>,
) -> Result<String, JsError> {
    sdk::pend_pre(recipient_pk, refund_pk, &rho).map_err(js_err)
}

/// `noteCommitment(position, shares, pre)`: `cm` of `shares` (decimal) of a position (`token |
/// mode << 160`) to a `pre` or `pendPre` (SPEC §1.3, §1.4).
#[wasm_bindgen(js_name = noteCommitment)]
pub fn note_commitment_js(position: &str, shares: &str, pre: &str) -> Result<String, JsError> {
    sdk::note_commitment(position, shares, pre).map_err(js_err)
}

/// `nullifier(sk, cm, index, scope)`: the nullifier of an ordinary note at leaf `index` (SPEC
/// §1.5).
#[wasm_bindgen(js_name = nullifier)]
pub fn nullifier_js(
    #[wasm_bindgen(unchecked_param_type = "number[]")] sk: Vec<u32>,
    cm: &str,
    index: u32,
    #[wasm_bindgen(unchecked_param_type = "number[]")] scope: Vec<u32>,
) -> Result<String, JsError> {
    sdk::nullifier(&sk, cm, index, &scope).map_err(js_err)
}

/// `pendingNullifier(pendPre, cm, index, scope)`: the nullifier of a pending note at leaf `index`,
/// the same for a claim and a refund of that leaf (SPEC §1.7, OPEN_QUESTIONS.md Q10).
#[wasm_bindgen(js_name = pendingNullifier)]
pub fn pending_nullifier_js(
    #[wasm_bindgen(js_name = pendPre)] pend_pre: &str,
    cm: &str,
    index: u32,
    #[wasm_bindgen(unchecked_param_type = "number[]")] scope: Vec<u32>,
) -> Result<String, JsError> {
    sdk::pending_nullifier(pend_pre, cm, index, &scope).map_err(js_err)
}

/// `scope(chainId, pool)`: the pool's five scope elements (SPEC §1.6).
#[wasm_bindgen(js_name = scope, unchecked_return_type = "number[]")]
pub fn scope_js(
    #[wasm_bindgen(js_name = chainId)] chain_id: u64,
    pool: &str,
) -> Result<JsValue, JsError> {
    let s = sdk::scope(chain_id, pool).map_err(js_err)?;
    Ok(js_elems(&s))
}

/// Whether `verify` (a native verifier of `seal_core::verify`) accepts the proof `proof` (0x-hex)
/// with `public_values`; an error only when `proof` is not hex.
pub fn verifies(
    verify: fn(&[u8], &[u32]) -> Result<(), VerifyError>,
    proof: &str,
    public_values: &[u32],
) -> Result<bool> {
    Ok(verify(&unhex(proof).context("proof")?, public_values).is_ok())
}

/// `verifyTransact(proof, publicValues)`: whether `TransactVerifierP100T` accepts the proof
/// (0x-hex) with its 76 public values; the relayer's native verifier (SPEC §5.7).
#[wasm_bindgen(js_name = verifyTransact)]
pub fn verify_transact_js(
    proof: &str,
    #[wasm_bindgen(js_name = publicValues, unchecked_param_type = "number[]")] public_values: Vec<
        u32,
    >,
) -> Result<bool, JsError> {
    verifies(verify_transact, proof, &public_values).map_err(js_err)
}

/// `verifyConsolidate(proof, publicValues)`: whether `ConsolidateVerifierP100T` accepts the
/// proof (0x-hex) with its 93 public values (SPEC §5.7).
#[wasm_bindgen(js_name = verifyConsolidate)]
pub fn verify_consolidate_js(
    proof: &str,
    #[wasm_bindgen(js_name = publicValues, unchecked_param_type = "number[]")] public_values: Vec<
        u32,
    >,
) -> Result<bool, JsError> {
    verifies(verify_consolidate, proof, &public_values).map_err(js_err)
}

/// `verifyBatch(proof, publicValues)`: whether the batch client proof (0x-hex `ClientProof`
/// bytes) proves exactly these 76 public values under `P100_BATCH`: the relayer's admission
/// check of the proof (`seal-stark batch-check`).
#[wasm_bindgen(js_name = verifyBatch)]
pub fn verify_batch_js(
    proof: &str,
    #[wasm_bindgen(js_name = publicValues, unchecked_param_type = "number[]")] public_values: Vec<
        u32,
    >,
) -> Result<bool, JsError> {
    verifies_batch(proof, &public_values).map_err(js_err)
}

#[cfg(test)]
mod tests_witness;

#[cfg(test)]
mod tests {
    use super::tests_witness::transfer_witness;
    use super::*;

    /// The proof (0x-hex) and public values of a committed forge fixture of the direct verifiers.
    fn fixture(name: &str) -> (String, Vec<u32>) {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../seal-pool/packages/contracts/test/fixtures/seal/"
        );
        let json: Value =
            serde_json::from_str(&std::fs::read_to_string(format!("{path}{name}")).unwrap())
                .unwrap();
        let pv = json["pv"].as_array().unwrap();
        let pv = pv.iter().map(|x| x.as_u64().unwrap() as u32).collect();
        (json["calldata"].as_str().unwrap().to_string(), pv)
    }

    /// The verifiers accept their fixtures and refuse a changed public value or the other
    /// relation's proof; a proof that is not hex is an error.
    #[test]
    fn verifies_the_fixtures() {
        let (tp, tpv) = fixture("transact-transfer-p100t.json");
        let (cp, cpv) = fixture("consolidate-three-p100t.json");
        assert!(verifies(verify_transact, &tp, &tpv).unwrap());
        assert!(verifies(verify_consolidate, &cp, &cpv).unwrap());
        let mut changed = tpv.clone();
        changed[0] ^= 1;
        assert!(!verifies(verify_transact, &tp, &changed).unwrap());
        assert!(!verifies(verify_transact, &cp, &cpv).unwrap());
        assert!(!verifies(verify_consolidate, &tp, &tpv).unwrap());
        assert!(verifies(verify_transact, "0xzz", &tpv).is_err());
    }

    fn field<'a>(j: &'a Value, key: &str) -> &'a Value {
        j.get(key).unwrap_or_else(|| panic!("no {key}"))
    }

    /// A batch slot of a transfer binds `BATCH_TAG`, its bytes are the postcard `ClientProof` the
    /// aggregator reads (verified under `P100_BATCH`), it proves the same statement as the direct
    /// proof except the context, and `verifyBatch` refuses a changed value or a direct proof.
    /// Prints the proving time and size of both (`cargo test --release -p seal-wasm -- --nocapture`).
    #[test]
    fn proves_a_batch_slot() {
        let witness = transfer_witness("");
        let t = std::time::Instant::now();
        let batch: Value = serde_json::from_str(&prove_batch_json(&witness).unwrap()).unwrap();
        let batch_ms = t.elapsed().as_millis();
        let t = std::time::Instant::now();
        let direct: Value = serde_json::from_str(&prove_transact_json(&witness).unwrap()).unwrap();
        let direct_ms = t.elapsed().as_millis();
        let proof = field(&batch, "proof").as_str().unwrap();
        let bytes = unhex(proof).unwrap();
        let direct_bytes = (field(&direct, "proof").as_str().unwrap().len() - 2) / 2;
        println!(
            "batch slot: {batch_ms} ms, {} bytes; direct P100T: {direct_ms} ms, {direct_bytes} bytes",
            bytes.len()
        );
        assert_eq!(field(&batch, "method"), "batch");
        assert!(batch.get("calldata").is_none());
        assert_eq!(
            field(&batch, "actionHash").as_str().unwrap(),
            seal_client::codec::hex(&batch_tag())
        );
        let pv: Vec<u32> = field(&batch, "publicValues")
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x.as_u64().unwrap() as u32)
            .collect();
        assert_eq!(pv.len(), 76);
        let slot = ClientProof::<BatchSlot>::from_bytes(&bytes).unwrap();
        assert!(BatchSlot::verify_client(&P100_BATCH, &slot));
        assert_eq!(
            slot.pv
                .iter()
                .map(|x| x.as_canonical_u32())
                .collect::<Vec<_>>(),
            pv
        );
        assert!(verifies_batch(proof, &pv).unwrap());
        let mut changed = pv.clone();
        changed[0] ^= 1;
        assert!(!verifies_batch(proof, &changed).unwrap());
        let dpv: Vec<u32> = field(&direct, "publicValues")
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x.as_u64().unwrap() as u32)
            .collect();
        assert!(!verifies_batch(field(&direct, "proof").as_str().unwrap(), &dpv).unwrap());
        // Root, nullifiers, payment and fee outputs, public asset and output, scope: the same
        // statement (the change takes a fresh blinding). The context hash (pv[62..70]) differs
        // by the action hash.
        assert_eq!(pv[..32], dpv[..32]);
        assert_eq!(pv[40..62], dpv[40..62]);
        assert_ne!(pv[62..70], dpv[62..70]);
        assert_eq!(pv[70..], dpv[70..]);
    }

    /// Proves `witness` as a transfer, or with `consolidation` as a consolidation, under fixed
    /// seeds: the proof bytes and public values. On one thread: when another crate of the build
    /// turns on Plonky3's `parallel`, the proof-of-work search returns whichever nonce a thread
    /// finds first, and one witness proves to different bytes each time.
    fn seeded_proof(witness: &str, consolidation: bool) -> (Vec<u8>, Vec<u32>) {
        let one = rayon::ThreadPoolBuilder::new().num_threads(1).build();
        one.unwrap()
            .install(|| seeded_proof_here(witness, consolidation))
    }

    fn seeded_proof_here(witness: &str, consolidation: bool) -> (Vec<u8>, Vec<u32>) {
        use rand::SeedableRng;
        use seal_client::transact::transact;
        let config = PROFILE.config_with_rngs(StdRng::seed_from_u64(7), StdRng::seed_from_u64(8));
        let mut rng = StdRng::seed_from_u64(9);
        let proved = if consolidation {
            let req = ConsolidateRequest::from_json(witness).unwrap();
            consolidate(&PROFILE, &config, &req, &mut rng)
                .unwrap()
                .proved
        } else {
            let req = TransactRequest::from_json(witness).unwrap();
            transact(&PROFILE, &config, &req, &mut rng).unwrap().proved
        };
        let pv = proved.pv.iter().map(|x| x.as_canonical_u32()).collect();
        (proved.proof, pv)
    }

    /// `witness` with its `leaves` replaced by `root` and `paths` from a `PoolTree` appended in
    /// two chunks and holding a leaf past them (#370).
    fn path_witness(witness: &str) -> (String, Value) {
        let mut w: Map<String, Value> = serde_json::from_str(witness).unwrap();
        let line = w.remove("leaves").unwrap()[0].as_str().unwrap().to_string();
        let cms: Vec<String> = line.split_whitespace().skip(1).map(String::from).collect();
        let mut tree = PoolTree::new();
        tree.append_hex(&cms[..1]).unwrap();
        tree.append_hex(&cms[1..]).unwrap();
        let mut rng: StdRng = rand::SeedableRng::seed_from_u64(1);
        let next = seal_core::note::random_digest(&mut rng);
        tree.append_hex(&[seal_client::codec::digest_hex(&next)])
            .unwrap();
        let indices: Vec<u32> = serde_json::from_value(w["inIndex"].clone()).unwrap();
        let m: Map<String, Value> =
            serde_json::from_str(&tree.membership_json(cms.len() as u32, &indices).unwrap())
                .unwrap();
        w.extend(m.clone());
        (Value::Object(w).to_string(), Value::Object(m))
    }

    /// A witness of the root and the inputs' paths proves, bit for bit, what the witness of every
    /// leaf proves under the same seeds: a transfer and a consolidation of its two notes. A path
    /// that misses the root, or a witness with both, is refused before proving.
    #[test]
    fn path_witness_proves_what_leaves_prove() {
        let leaves = transfer_witness("");
        let (paths, m) = path_witness(&leaves);
        assert_eq!(m["paths"].as_array().unwrap().len(), 2);
        assert_eq!(seeded_proof(&leaves, false), seeded_proof(&paths, false));

        let mut c: Map<String, Value> = serde_json::from_str(&leaves).unwrap();
        c.retain(|k, _| {
            [
                "in", "inIndex", "leaves", "chainId", "pool", "relayer", "expiry",
            ]
            .contains(&k.as_str())
        });
        let consolidation = Value::Object(c).to_string();
        let (consolidation_paths, _) = path_witness(&consolidation);
        assert_eq!(
            seeded_proof(&consolidation, true),
            seeded_proof(&consolidation_paths, true)
        );

        let mut wrong: Map<String, Value> = serde_json::from_str(&paths).unwrap();
        wrong["paths"][1][0] = wrong["paths"][0][0].clone();
        let err = prove_transact_json(&Value::Object(wrong).to_string()).unwrap_err();
        assert!(format!("{err:#}").contains("is not at leaf 1"), "{err:#}");
        let mut both: Map<String, Value> = serde_json::from_str(&leaves).unwrap();
        both.extend(m.as_object().unwrap().clone());
        assert!(prove_transact_json(&Value::Object(both).to_string()).is_err());
    }

    /// A witness may name the batch tag itself, never another action hash.
    #[test]
    fn a_batch_slot_binds_only_the_batch_tag() {
        let other = transfer_witness(&format!(r#", "actionHash": "0x{}""#, "11".repeat(32)));
        let err = prove_batch_json(&other).unwrap_err();
        assert!(format!("{err:#}").contains("batch tag"), "{err:#}");
    }
}
