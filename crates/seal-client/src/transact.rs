//! Transact proofs from a wallet (docs/SPEC.md §2, §4, §7): the JSON witness, proving with the
//! Plonky3 and flat EVM checks, and the `SealPool.transact` / `transactForAction` calldata.
//! `seal-stark transact` and the browser prover (`seal-wasm`, `proveTransact`) share all of it.

use std::fmt::Write as _;

use anyhow::{Context, Result, anyhow, bail};
use p3_field::PrimeField32;
use rand::rngs::StdRng;
use serde::Deserialize;

use crate::codec::{
    addr, addr_word, digest, fe_list, hex, keccak, opt_addr, opt_amount, opt_word, pv_digest,
    u_word,
};
use crate::membership::{Membership, Merkle};
use crate::memo;
use crate::notes::{NoteFile, NoteJson, PendingOpening, Position, Spend};
use crate::words::{op_named, pool_account};
use seal_core::F;
use seal_core::config::{DirectConfig, Profile};
use seal_core::evm::{Verifier, encode_proof};
use seal_core::hash::Digest;
use seal_core::keys::{HINT_BYTES, Hint, Op, PoolAccount};
use seal_core::note::{Note, Owner, Sk, commitment, pk, random_digest};
use seal_core::pending::PendingNote;
use seal_core::prove::{prove_transact_with_config, verify_transact};
use seal_core::statement::{TransactCtx, scope};
use seal_core::trace::transact::{Input, Output, TransactWitness};

/// Public-value offsets of `TransactAir<2, 3>` (SPEC §2.2): root, nf[2], cmOut[3].
pub const PV_ROOT: usize = 0;
pub const PV_NF: usize = 8;
pub const PV_CM_OUT: usize = 24;
pub const N_OUT: usize = 3;
/// Public values of a transact proof.
pub const PV_LEN: usize = 76;
pub const DIGEST_LEN: usize = 8;
const TRANSACT_SIG: &str =
    "transact(bytes,uint256[76],address,address,uint256,bytes32,bytes32,bytes32,uint256)";
const TRANSACT_FOR_ACTION_SIG: &str =
    "transactForAction(bytes,uint256[76],address,uint256,bytes32,bytes32,bytes32,uint256)";

/// A proof checked by Plonky3 and the flat EVM verifier: its public values and verifier
/// calldata.
pub struct Proved {
    pub pv: Vec<F>,
    pub proof: Vec<u8>,
}

/// A transaction to prove: spend `inputs` (1 or 2) into `outputs`, with `public_out` leaving
/// the pool, bound to `ctx` (SPEC §2).
pub struct Tx<'a> {
    pub inputs: &'a [Spend],
    /// Payment, change and the relayer's private fee note (SPEC §2.1).
    pub outputs: [Output; N_OUT],
    pub public_out: u128,
    pub ctx: &'a TransactCtx,
    /// Refund the pending inputs (sender's key) instead of claiming them (SPEC §1.7).
    pub refund: bool,
}

/// A zero-share output to a fresh precommitment of `sk`: an unused output slot.
pub fn zero_output(sk: &Sk, rng: &mut StdRng) -> Output {
    Output {
        pre: Owner::new(pk(sk), rng).pre(),
        shares: 0,
    }
}

/// Proves `tx` under `config` (`Profile::config`: masks and salts from OS randomness; seeded
/// only by the fixture commands); a missing second input is disabled with a dummy nullifier
/// drawn from `rng`. The proof is checked by Plonky3's verifier and by the flat mirror of the
/// EVM verifier before it is returned.
pub fn prove_tx(
    p: &Profile,
    config: &DirectConfig,
    tree: &impl Merkle,
    tx: Tx,
    rng: &mut StdRng,
) -> Result<Proved> {
    prove_witness(p, config, &tx_witness(tree, tx, rng)?)
}

/// The witness of `tx` against `tree`'s root (the pool's leaves, or the inputs' paths), after
/// the checks a proof of it needs: one or two distinct inputs of one position, balanced shares,
/// and pending inputs this key may claim or refund. A missing second input is disabled with a
/// dummy nullifier drawn from `rng`.
pub fn tx_witness(
    tree: &impl Merkle,
    tx: Tx,
    rng: &mut StdRng,
) -> Result<TransactWitness<2, N_OUT>> {
    let Tx {
        inputs,
        outputs,
        public_out,
        ctx,
        refund,
    } = tx;
    if inputs.is_empty() || inputs.len() > 2 {
        bail!("need one or two inputs");
    }
    let pos = inputs[0].pos;
    if inputs.iter().any(|s| s.pos != pos) {
        bail!("all inputs must hold the same position");
    }
    if inputs.len() == 2 && inputs[0].index == inputs[1].index {
        bail!("the same note twice");
    }
    let total_in: u128 = inputs.iter().map(|s| s.shares).sum();
    let total_out = outputs
        .iter()
        .map(|o| o.shares)
        .try_fold(public_out, u128::checked_add)
        .ok_or_else(|| anyhow!("overflow"))?;
    if total_in != total_out {
        bail!("inputs ({total_in}) != outputs + publicOut ({total_out})");
    }
    let asset = pos.asset();
    for s in inputs {
        if let Some(o) = &s.pending
            && !o.note(asset, s.shares).may_spend(&pk(&s.sk), refund)
        {
            bail!(
                "this key may not {} pending note {}",
                if refund { "refund" } else { "claim" },
                s.index
            );
        }
    }
    let spend = |s: &Spend| match &s.pending {
        Some(o) => Input::Pending {
            note: o.note(asset, s.shares),
            sk: s.sk,
            index: s.index,
            path: Box::new(tree.path(s.index)),
        },
        None => Input::Note {
            note: Note {
                asset,
                shares: s.shares,
                owner: s.owner,
            },
            sk: s.sk,
            index: s.index,
            path: Box::new(tree.path(s.index)),
        },
    };
    let second = match inputs.get(1) {
        Some(s) => spend(s),
        None => Input::Dummy {
            sk: inputs[0].sk,
            rho: random_digest(rng),
        },
    };
    Ok(TransactWitness::<2, N_OUT> {
        asset,
        root: tree.root(),
        inputs: [spend(&inputs[0]), second],
        outputs,
        public_out,
        ctx: ctx.limbs(),
        scope: scope(ctx.chain_id, &ctx.pool),
        refund,
    })
}

/// Proves `w` under `config`, checked by Plonky3's verifier and by the flat mirror of the EVM
/// verifier before it is returned.
pub fn prove_witness(
    p: &Profile,
    config: &DirectConfig,
    w: &TransactWitness<2, N_OUT>,
) -> Result<Proved> {
    let (proof, pv) = prove_transact_with_config(config, p, w);
    if !verify_transact::<2, N_OUT>(p, &proof, &pv) {
        bail!("the proof does not verify (bad witness?)");
    }
    let v = Verifier::transact(p);
    let cd = encode_proof(&v.shape, &proof);
    v.verify(&cd, &pv)
        .map_err(|e| anyhow!("flat EVM verifier rejects the proof: {e:?}"))?;
    Ok(Proved { pv, proof: cd })
}

/// ABI calldata of `transact` (action hash 0) or `transactForAction` (otherwise; the caller is
/// the recipient), SPEC §4.2.
pub fn pool_calldata(proved: &Proved, c: &TransactCtx) -> (&'static str, Vec<u8>) {
    let action = c.action_hash != [0; 32];
    let (name, sig) = if action {
        ("transactForAction", TRANSACT_FOR_ACTION_SIG)
    } else {
        ("transact", TRANSACT_SIG)
    };
    let mut head: Vec<[u8; 32]> = Vec::new();
    let words = 1 + PV_LEN + if action { 6 } else { 7 };
    head.push(u_word(32 * words as u128));
    head.extend(
        proved
            .pv
            .iter()
            .map(|x| u_word(x.as_canonical_u32() as u128)),
    );
    if !action {
        head.push(addr_word(&c.recipient));
    }
    head.push(addr_word(&c.relayer));
    head.push(u_word(c.fee));
    head.push(c.action_hash);
    head.push(c.memo_hash);
    head.push(c.hint);
    head.push(u_word(c.expiry as u128));
    let mut cd = keccak(sig.as_bytes())[..4].to_vec();
    head.iter().for_each(|w| cd.extend_from_slice(w));
    append_bytes(&mut cd, &proved.proof);
    (name, cd)
}

/// Appends the tail of a dynamic `bytes` argument: its length, then the bytes zero-padded to a
/// word.
pub fn append_bytes(cd: &mut Vec<u8>, b: &[u8]) {
    cd.extend_from_slice(&u_word(b.len() as u128));
    cd.extend_from_slice(b);
    cd.resize(cd.len() + (32 - b.len() % 32) % 32, 0);
}

/// The proof as JSON: statement fields, ctx, public values, proof and (with `calldata`) the
/// pool calldata.
pub fn proved_json(
    proved: &Proved,
    pos: &Position,
    public_out: u128,
    c: &TransactCtx,
    extra: &str,
    calldata: bool,
) -> String {
    let pv = &proved.pv;
    let d = |k: usize| pv_digest(pv, k);
    let mut j = String::from("{\n");
    j.push_str(extra);
    let _ = writeln!(j, "  \"position\": \"{}\",", hex(&pos.word()));
    let _ = writeln!(j, "  \"root\": \"{}\",", d(PV_ROOT));
    let _ = writeln!(
        j,
        "  \"nf\": [\"{}\", \"{}\"],",
        d(PV_NF),
        d(PV_NF + DIGEST_LEN)
    );
    let cms: Vec<String> = (0..N_OUT)
        .map(|k| format!("\"{}\"", d(PV_CM_OUT + k * DIGEST_LEN)))
        .collect();
    let _ = writeln!(j, "  \"cm\": [{}],", cms.join(", "));
    let _ = writeln!(j, "  \"publicOut\": \"{public_out}\",");
    let _ = writeln!(j, "  \"chainId\": {},", c.chain_id);
    let _ = writeln!(j, "  \"pool\": \"{}\",", hex(&c.pool));
    let _ = writeln!(j, "  \"recipient\": \"{}\",", hex(&c.recipient));
    let _ = writeln!(j, "  \"relayer\": \"{}\",", hex(&c.relayer));
    let _ = writeln!(j, "  \"fee\": \"{}\",", c.fee);
    let _ = writeln!(j, "  \"actionHash\": \"{}\",", hex(&c.action_hash));
    let _ = writeln!(j, "  \"memoHash\": \"{}\",", hex(&c.memo_hash));
    let _ = writeln!(j, "  \"hint\": \"{}\",", hex(&c.hint));
    let _ = writeln!(j, "  \"expiry\": {},", c.expiry);
    let _ = writeln!(j, "  \"pv\": [{}],", fe_list(pv));
    if calldata {
        let (method, cd) = pool_calldata(proved, c);
        let _ = writeln!(j, "  \"proof\": \"{}\",", hex(&proved.proof));
        let _ = writeln!(j, "  \"method\": \"{method}\",");
        let _ = writeln!(j, "  \"calldata\": \"{}\"", hex(&cd));
    } else {
        let _ = writeln!(j, "  \"proof\": \"{}\"", hex(&proved.proof));
    }
    j.push_str("}\n");
    j
}

/// Output 0 of a wallet that derives from its words, when it is not `to` (SPEC §1.2).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DerivedPayment {
    /// A note of the account's own key (a split).
    Own,
    /// A pending payment to another account's key (SPEC §1.7).
    Pending(Digest),
    /// A pending payment to this action's payment link.
    Link,
}

/// What a wallet that derives from its 24 words adds to a transact (SPEC §1.2, §4.13): every
/// output of its own key takes `output.rho` of the action's first nullifier, a pending payment
/// `payment.rho`, and the proof carries the action's hint.
pub struct FromWords {
    pub account: PoolAccount,
    /// Output 0 as the account's own note or a pending payment, of this many shares.
    pub payment: Option<(DerivedPayment, u128)>,
    /// The hint's operation. By default: refund with `refund`, split or transfer with
    /// `payment`, direct with `to`, withdraw otherwise.
    pub op: Option<Op>,
    /// What an RFQ leg receives: its hint's `b`.
    pub received: u128,
}

/// A transfer, withdraw, claim or refund: the inputs of `seal-stark transact` (SPEC §2, §7). Output 0
/// pays `to` (a zero-share note to self when `None`); output 1 is the change to the first
/// input's key; output 2 is the relayer's private fee note `fee_to` (a zero-share note to self
/// when `None`, SPEC §2.1). `refund` refunds pending inputs instead of claiming them (§1.7).
/// With `words`, the change and the notes to self are the account's, derived from its words.
pub struct TransactRequest {
    pub inputs: Vec<NoteFile>,
    /// The leaf index of each input (SPEC §1.5: the nullifier binds it).
    pub indices: Vec<u32>,
    /// The pool's leaves under the root to prove against, or the root and the inputs' paths.
    pub membership: Membership,
    pub to: Option<(Digest, u128)>,
    pub fee_to: Option<(Digest, u128)>,
    pub refund: bool,
    pub public_out: u128,
    pub ctx: TransactCtx,
    /// The memo whose keccak256 is `ctx.memo_hash`, delivered off chain (SPEC §4.13), if given.
    pub memo: Option<Vec<u8>>,
    pub words: Option<FromWords>,
}

/// The JSON witness of a transact proof (`seal-stark transact --witness`, `proveTransact`): the
/// flags of `seal-stark transact` in camelCase, with `in` holding the note files themselves,
/// `inIndex` their leaf indices, and `leaves` the lines of the `--leaves` file or instead
/// `root` and `paths`, each input's path to it ([`Membership::from_witness`]). Amounts are decimal strings, `chainId` and
/// `expiry` numbers, addresses and hashes hex; omitted optional fields take the flags'
/// defaults (zero). `memo` (hex, `MEMO_BYTES`) binds `memoHash = keccak256(memo)` and is
/// returned beside the proof; or `memoHash` is bound as given. `words` derives the outputs
/// from the recovery words; `toSelf`, `toPendingPk` and `toLink` (with `toShares`), `hintOp`
/// and `received` need it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TransactJson {
    #[serde(rename = "in")]
    inputs: Vec<NoteJson>,
    in_index: Vec<u32>,
    leaves: Option<Vec<String>>,
    root: Option<String>,
    paths: Option<Vec<Vec<String>>>,
    to_pre: Option<String>,
    #[serde(default)]
    to_self: bool,
    to_pending_pk: Option<String>,
    #[serde(default)]
    to_link: bool,
    to_shares: Option<String>,
    fee_pre: Option<String>,
    fee_shares: Option<String>,
    #[serde(default)]
    refund: bool,
    public_out: Option<String>,
    chain_id: u64,
    pool: String,
    recipient: Option<String>,
    relayer: Option<String>,
    fee: Option<String>,
    action_hash: Option<String>,
    memo: Option<String>,
    memo_hash: Option<String>,
    hint: Option<String>,
    expiry: u64,
    words: Option<String>,
    hint_op: Option<String>,
    received: Option<String>,
}

impl TransactRequest {
    /// The request of a JSON witness.
    pub fn from_json(s: &str) -> Result<Self> {
        let j: TransactJson = serde_json::from_str(s).context("transact witness JSON")?;
        let targets = [
            j.to_pre.is_some(),
            j.to_self,
            j.to_pending_pk.is_some(),
            j.to_link,
        ];
        let to_shares = match (targets.iter().filter(|t| **t).count(), &j.to_shares) {
            (0, None) => None,
            (1, Some(n)) => Some(opt_amount(Some(n), "toShares")?),
            (0 | 1, _) => bail!("toShares goes with one of toPre, toSelf, toPendingPk, toLink"),
            _ => bail!("give one of toPre, toSelf, toPendingPk, toLink"),
        };
        let to = match (&j.to_pre, to_shares) {
            (Some(pre), Some(n)) => Some((digest(pre)?, n)),
            _ => None,
        };
        let payment = match (j.to_self, &j.to_pending_pk, j.to_link, to_shares) {
            (true, _, _, Some(n)) => Some((DerivedPayment::Own, n)),
            (_, Some(k), _, Some(n)) => Some((DerivedPayment::Pending(digest(k)?), n)),
            (_, _, true, Some(n)) => Some((DerivedPayment::Link, n)),
            _ => None,
        };
        let fee_to = match (&j.fee_pre, &j.fee_shares) {
            (Some(pre), Some(n)) => Some((digest(pre)?, opt_amount(Some(n), "feeShares")?)),
            (None, None) => None,
            _ => bail!("feePre and feeShares go together"),
        };
        let (memo, memo_hash) = memo::from_witness(j.memo.as_deref(), j.memo_hash.as_deref())?;
        let ctx = TransactCtx {
            chain_id: j.chain_id,
            pool: addr(&j.pool)?,
            recipient: opt_addr(j.recipient.as_deref())?,
            relayer: opt_addr(j.relayer.as_deref())?,
            fee: opt_amount(j.fee.as_deref(), "fee")?,
            action_hash: opt_word(j.action_hash.as_deref())?,
            memo_hash,
            hint: crate::codec::opt_word(j.hint.as_deref())?,
            expiry: j.expiry,
        };
        let words = match &j.words {
            Some(w) => Some(FromWords {
                account: pool_account(w, ctx.chain_id, ctx.pool)?,
                payment,
                op: j.hint_op.as_deref().map(op_named).transpose()?,
                received: opt_amount(j.received.as_deref(), "received")?,
            }),
            None if payment.is_some() || j.hint_op.is_some() || j.received.is_some() => {
                bail!("toSelf, toPendingPk, toLink, hintOp and received need words")
            }
            None => None,
        };
        Ok(TransactRequest {
            inputs: j
                .inputs
                .iter()
                .map(NoteFile::from_json)
                .collect::<Result<_>>()?,
            membership: Membership::from_witness(j.leaves, j.root, j.paths, &j.in_index)?,
            indices: j.in_index,
            to,
            fee_to,
            refund: j.refund,
            public_out: opt_amount(j.public_out.as_deref(), "publicOut")?,
            ctx,
            memo,
            words,
        })
    }
}

/// A proved transfer or withdraw: the proof, what it is bound to, and the notes it makes for
/// the prover.
pub struct Transacted {
    pub proved: Proved,
    pub pos: Position,
    pub public_out: u128,
    pub ctx: TransactCtx,
    /// The memo of the request, written beside the proof.
    pub memo: Option<Vec<u8>>,
    /// The change note (output 1): an ordinary note file of the first input's key, or of the
    /// account with `words`.
    pub change: NoteFile,
    /// The action's recovery hint (SPEC §4.13), with `words`.
    pub hint: Option<[u8; HINT_BYTES]>,
    /// The account's own note file of output 0, with `words`: a split's note, or the sender's
    /// copy of a pending payment (to refund it).
    pub payment: Option<NoteFile>,
    /// The payment link's own note file (its one-time key), for a payment to a link.
    pub link: Option<NoteFile>,
}

impl Transacted {
    /// The proof JSON of `seal-stark transact --out`, with the pool calldata, the memo and the hint,
    /// if any.
    pub fn json(&self) -> String {
        let extra = memo::json_line(self.memo.as_deref());
        proved_json(
            &self.proved,
            &self.pos,
            self.public_out,
            &self.ctx,
            &extra,
            true,
        )
    }
}

/// The outputs of a request, before proving: everything the proof binds, and the notes it
/// makes for the prover.
pub struct Plan {
    pub outputs: [Output; N_OUT],
    pub ctx: TransactCtx,
    pub memo: Option<Vec<u8>>,
    pub change: NoteFile,
    pub hint: Option<[u8; HINT_BYTES]>,
    pub payment: Option<NoteFile>,
    pub link: Option<NoteFile>,
}

/// A pending note's file held by `sk` (its `owner` is unused, SPEC §1.7).
fn pending_file(sk: Sk, pos: Position, p: &PendingNote) -> NoteFile {
    NoteFile {
        sk,
        owner: Owner {
            pk: pk(&sk),
            blind: [F::new(0); 7],
        },
        note: Some((pos, p.shares)),
        pending: Some(PendingOpening {
            recipient_pk: p.recipient_pk,
            refund_pk: p.refund_pk,
            rho: p.rho,
        }),
        deposit_hint: None,
    }
}

/// The outputs of `req` spending `inputs` (SPEC §2.1). Without words, the change and the notes
/// to self take fresh blindings from `rng`; with words, they and a pending payment derive from
/// the action's first nullifier, and the context binds the symmetric hint (SPEC §1.2,
/// §4.13).
pub fn plan(req: &TransactRequest, inputs: &[Spend], rng: &mut StdRng) -> Result<Plan> {
    let first = inputs
        .first()
        .ok_or_else(|| anyhow!("need one or two inputs"))?;
    let pos = first.pos;
    let asset = pos.asset();
    let total_in: u128 = inputs.iter().map(|s| s.shares).sum();
    let change_of = |to: &Output, fee_out: &Output| {
        total_in
            .checked_sub(to.shares)
            .and_then(|x| x.checked_sub(req.public_out))
            .and_then(|x| x.checked_sub(fee_out.shares))
            .ok_or_else(|| {
                anyhow!("inputs hold {total_in} shares, less than toShares + publicOut + feeShares")
            })
    };
    let paid = |o: Option<(Digest, u128)>| o.map(|(pre, shares)| Output { pre, shares });
    let Some(w) = &req.words else {
        // Output 0: the payment; output 1: the change to self; output 2: the relayer's private
        // fee note (SPEC §2.1). Outputs 0 and 2 default to zero-share notes to self.
        let to = paid(req.to).unwrap_or_else(|| zero_output(&first.sk, rng));
        let fee_out = paid(req.fee_to).unwrap_or_else(|| zero_output(&first.sk, rng));
        let change = change_of(&to, &fee_out)?;
        let change_file = NoteFile {
            sk: first.sk,
            owner: Owner::new(pk(&first.sk), rng),
            note: Some((pos, change)),
            pending: None,
            deposit_hint: None,
        };
        let outputs = [
            to,
            Output {
                pre: change_file.owner.pre(),
                shares: change,
            },
            fee_out,
        ];
        return Ok(Plan {
            outputs,
            ctx: req.ctx,
            memo: req.memo.clone(),
            change: change_file,
            hint: None,
            payment: None,
            link: None,
        });
    };
    let a = &w.account;
    let nf0 = first.nullifier(&scope(req.ctx.chain_id, &req.ctx.pool));
    let own = |slot: u8| a.output_owner(&nf0, slot);
    let zero = |slot: u8| -> Result<Output> {
        Ok(Output {
            pre: own(slot)?.pre(),
            shares: 0,
        })
    };
    let (mut payment, mut link) = (None, None);
    let to = match (paid(req.to), w.payment) {
        (Some(_), Some(_)) => bail!("give one payment output"),
        (Some(o), None) => o,
        (None, None) => zero(0)?,
        (None, Some((DerivedPayment::Own, v))) => {
            let owner = own(0)?;
            payment = Some(NoteFile {
                sk: a.sk,
                owner,
                note: Some((pos, v)),
                pending: None,
                deposit_hint: None,
            });
            Output {
                pre: owner.pre(),
                shares: v,
            }
        }
        (None, Some((DerivedPayment::Pending(r), v))) => {
            let p = a.payment(&nf0, r, asset, v)?;
            payment = Some(pending_file(a.sk, pos, &p));
            Output {
                pre: p.pre(),
                shares: v,
            }
        }
        (None, Some((DerivedPayment::Link, v))) => {
            let link_sk = a.link_sk(&nf0)?;
            let p = a.payment(&nf0, pk(&link_sk), asset, v)?;
            payment = Some(pending_file(a.sk, pos, &p));
            link = Some(pending_file(link_sk, pos, &p));
            Output {
                pre: p.pre(),
                shares: v,
            }
        }
    };
    let fee_out = match paid(req.fee_to) {
        Some(o) => o,
        None => zero(2)?,
    };
    let change = change_of(&to, &fee_out)?;
    let change_file = NoteFile {
        sk: a.sk,
        owner: own(1)?,
        note: Some((pos, change)),
        pending: None,
        deposit_hint: None,
    };
    let outputs = [
        to,
        Output {
            pre: change_file.owner.pre(),
            shares: change,
        },
        fee_out,
    ];
    let op = w.op.unwrap_or(match (req.refund, w.payment, req.to) {
        (true, _, _) => Op::Refund,
        (false, Some((DerivedPayment::Own, _)), _) => Op::Split,
        (false, Some(_), _) => Op::Transfer,
        (false, None, Some(_)) => Op::Direct,
        (false, None, None) => Op::Withdraw,
    });
    let b = if op == Op::Rfq { w.received } else { to.shares };
    let cms = outputs.map(|o| commitment(&o.pre, &asset, o.shares));
    let hint = a.action_hint(&nf0, &cms, Hint { op, a: change, b })?;
    let memo = req.memo.clone();
    let mut ctx = req.ctx;
    if ctx.hint != [0; 32] && ctx.hint != hint {
        bail!("hint differs from the hint derived from the recovery words");
    }
    ctx.hint = hint;
    Ok(Plan {
        outputs,
        ctx,
        memo,
        change: change_file,
        hint: Some(hint),
        payment,
        link,
    })
}

/// Proves `req` under `config` (`Profile::config` outside fixtures); the dummy nullifier, and
/// without words the blindings of the change and the notes to self, come from `rng`.
pub fn transact(
    p: &Profile,
    config: &DirectConfig,
    req: &TransactRequest,
    rng: &mut StdRng,
) -> Result<Transacted> {
    let prepared = prepare(req, rng)?;
    let proved = prove_witness(p, config, &prepared.witness)?;
    Ok(Transacted {
        proved,
        pos: prepared.pos,
        public_out: req.public_out,
        ctx: prepared.plan.ctx,
        memo: prepared.plan.memo,
        change: prepared.plan.change,
        hint: prepared.plan.hint,
        payment: prepared.plan.payment,
        link: prepared.plan.link,
    })
}

/// A request ready to prove: its witness, the spent position and the plan the witness binds.
pub struct Prepared {
    pub witness: TransactWitness<2, N_OUT>,
    pub pos: Position,
    pub plan: Plan,
}

/// The witness of `req` and its plan, before proving with any profile: the direct proof
/// (`transact`) or a batch client proof (`seal-wasm`'s `proveBatch`). The dummy nullifier, and
/// without words the blindings of the change and the notes to self, come from `rng`.
pub fn prepare(req: &TransactRequest, rng: &mut StdRng) -> Result<Prepared> {
    let inputs = Spend::all(&req.inputs, &req.indices, &req.membership)?;
    let plan = plan(req, &inputs, rng)?;
    let witness = tx_witness(
        &req.membership,
        Tx {
            inputs: &inputs,
            outputs: plan.outputs,
            public_out: req.public_out,
            ctx: &plan.ctx,
            refund: req.refund,
        },
        rng,
    )?;
    Ok(Prepared {
        witness,
        pos: inputs[0].pos,
        plan,
    })
}
