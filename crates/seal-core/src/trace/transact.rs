//! `TransactAir` witness, public values and trace (docs/SPEC.md §2, §7; layout:
//! `seal_air::trace::transact`).

use p3_field::{Field, PrimeCharacteristicRing};
use p3_matrix::dense::RowMajorMatrix;

use crate::hash::{BLOCK_LIMBS, Block};
use crate::note::share_block;
use seal_air::constraints::value::carry_bits;
use seal_air::params::{DEPTH, DIGEST, LIMB_BITS, SHARE_LIMBS, TAG_NF, TAG_NF_DUMMY};
use seal_air::trace::blake3::{STEPS, WIDTH as HASH_WIDTH, write_block};
use seal_air::transact::{
    AHI, ALO, ASSET, BIT, C, CARRY_BITS, CM_NONZERO, D, INV_LANE, K, Layout, R, S, TransactAir,
    WIDTH, Z_LANE,
};

use crate::F;
use crate::hash::{Digest, ZEROS, compress};
use crate::note::{
    Asset, Note, Owner, Scope, Sk, cm1_input, commitment, nk_input, out, pk, pk_input, share_limbs,
};
use crate::pending::{PendingNote, nk_pend_input};

/// One input of a transact proof.
#[derive(Clone, Debug)]
pub enum Input {
    /// A note in the tree, spent by `sk`.
    Note {
        note: Note,
        sk: Sk,
        index: u32,
        path: Box<[Digest; DEPTH]>,
    },
    /// A pending note in the tree, claimed by its recipient's `sk` (`refund = 0`) or refunded
    /// by its sender's (`refund = 1`) (docs/SPEC.md §1.7).
    Pending {
        note: PendingNote,
        sk: Sk,
        index: u32,
        path: Box<[Digest; DEPTH]>,
    },
    /// A disabled input: a dummy nullifier `H(TAG_NF_DUMMY ‖ sk ‖ rho)`, no membership.
    Dummy { sk: Sk, rho: Digest },
}

/// One output: an opaque precommitment and its shares.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Output {
    pub pre: Digest,
    pub shares: u128,
}

#[derive(Clone, Debug)]
pub struct TransactWitness<const N_IN: usize, const N_OUT: usize> {
    pub asset: Asset,
    pub root: Digest,
    pub inputs: [Input; N_IN],
    pub outputs: [Output; N_OUT],
    pub public_out: u128,
    pub ctx: [F; 8],
    /// The pool's scope (docs/SPEC.md §1.6).
    pub scope: Scope,
    /// Refund the pending inputs (sender's key) instead of claiming them (docs/SPEC.md §1.7).
    pub refund: bool,
}

/// Per-input values the trace needs.
struct InputRowsData {
    d: bool,
    /// Pending (docs/SPEC.md §1.7).
    k: bool,
    sk: Sk,
    /// `recipientPk ‖ refundPk` (pending), `pk ‖ 0` otherwise.
    pair_input: Block,
    pre_input: Block,
    shares: u128,
    nk_input: Block,
    x: Digest,
    index: u32,
    path: [Digest; DEPTH],
}

impl InputRowsData {
    /// `TAG_NF_PEND ‖ pre ‖ scope ‖ idx_lo ‖ idx_hi`, computed for every input (the AIR fixes
    /// its shape; the index lanes are the accumulators the `NK` row starts from).
    fn nkp_input(&self, scope: &Scope) -> Block {
        nk_pend_input(&out(self.pre_input), scope, self.index)
    }

    /// The nullifier key held in `C`: `nkPend` for a pending input, `nk` otherwise.
    fn key(&self, scope: &Scope) -> Digest {
        if self.k {
            out(self.nkp_input(scope))
        } else {
            out(self.nk_input)
        }
    }
}

/// `pk ‖ 0^8`: the `PAIR` row of an ordinary input, which only forwards `pk`.
fn forward_pk(pk: &Digest) -> Block {
    let mut s = [F::ZERO; BLOCK_LIMBS];
    s[..DIGEST].copy_from_slice(pk);
    s
}

fn input_data(input: &Input, asset: &Asset, scope: &Scope) -> InputRowsData {
    match input {
        Input::Note {
            note,
            sk,
            index,
            path,
        } => InputRowsData {
            d: false,
            k: false,
            sk: *sk,
            pair_input: forward_pk(&note.owner.pk),
            pre_input: note.owner.pre_input(),
            shares: note.shares,
            nk_input: nk_input(TAG_NF, sk, *index, scope),
            // The commitment under the proof's asset (equal to `note.commitment()` when the
            // note has that asset; otherwise membership fails).
            x: commitment(&note.owner.pre(), asset, note.shares),
            index: *index,
            path: **path,
        },
        Input::Pending {
            note,
            sk,
            index,
            path,
        } => {
            let mut pair_input = [F::ZERO; BLOCK_LIMBS];
            pair_input[..DIGEST].copy_from_slice(&note.recipient_pk);
            pair_input[DIGEST..].copy_from_slice(&note.refund_pk);
            InputRowsData {
                d: false,
                k: true,
                sk: *sk,
                pair_input,
                pre_input: note.pre_input(),
                shares: note.shares,
                // Hashed (the AIR fixes the row's shape) but unused: `C` takes `nkPend`.
                nk_input: nk_input(TAG_NF, sk, *index, scope),
                x: commitment(&note.pre(), asset, note.shares),
                index: *index,
                path: **path,
            }
        }
        Input::Dummy { sk, rho } => {
            // A chain owned by `sk` with zero shares; the path is unused.
            let owner = Owner {
                pk: pk(sk),
                blind: [F::ZERO; 7],
            };
            InputRowsData {
                d: true,
                k: false,
                sk: *sk,
                pair_input: forward_pk(&owner.pk),
                pre_input: owner.pre_input(),
                shares: 0,
                nk_input: nk_input(TAG_NF_DUMMY, sk, 0, scope),
                x: *rho,
                index: 0,
                path: core::array::from_fn(|l| ZEROS[l]),
            }
        }
    }
}

/// `nf_i` of an input in the pool of `scope`.
pub fn input_nullifier(input: &Input, asset: &Asset, scope: &Scope) -> Digest {
    let d = input_data(input, asset, scope);
    compress(&d.x, &d.key(scope))
}

/// Public values: `root ‖ nf[N_IN] ‖ cmOut[N_OUT] ‖ pubAsset ‖ publicOut ‖ ctx ‖ scope ‖
/// refund` (docs/SPEC.md §2.2).
pub fn public_values<const N_IN: usize, const N_OUT: usize>(
    w: &TransactWitness<N_IN, N_OUT>,
) -> Vec<F> {
    let mut pv = w.root.to_vec();
    for i in &w.inputs {
        pv.extend(input_nullifier(i, &w.asset, &w.scope));
    }
    for o in &w.outputs {
        pv.extend(commitment(&o.pre, &w.asset, o.shares));
    }
    let shown = if w.public_out != 0 {
        w.asset
    } else {
        [F::ZERO; 6]
    };
    pv.extend(shown);
    pv.extend(share_limbs(w.public_out));
    pv.extend(w.ctx);
    pv.extend(w.scope);
    pv.push(F::from_bool(w.refund));
    pv
}

/// The `rows × WIDTH` trace. `extra_capacity_bits` reserves room for the LDE.
pub fn generate_trace<const N_IN: usize, const N_OUT: usize>(
    air: &TransactAir<N_IN, N_OUT>,
    w: &TransactWitness<N_IN, N_OUT>,
    extra_capacity_bits: usize,
) -> RowMajorMatrix<F> {
    let lay: &Layout = &air.layout;
    let n = lay.rows / STEPS;
    let mut aux = vec![[F::ZERO; 16]; n];
    const EXT: usize = WIDTH - HASH_WIDTH;
    let mut inputs = vec![[F::ZERO; BLOCK_LIMBS]; n];
    let mut ext = vec![[F::ZERO; EXT]; n];
    let col = |c: usize| c - HASH_WIDTH;
    let asset = w.asset;
    for e in ext.iter_mut() {
        e[col(ASSET)..col(ASSET) + 6].copy_from_slice(&asset);
    }
    // Range rows: bits of limb t in the lanes, `R` rotated t times; `R` held from `from`.
    let range = |inputs: &mut Vec<Block>,
                 ext: &mut Vec<[F; EXT]>,
                 from: usize,
                 first: usize,
                 limbs: [F; SHARE_LIMBS],
                 raw: u128| {
        for r in from..first {
            ext[r][col(R)..col(R) + 8].copy_from_slice(&limbs);
        }
        for t in 0..=SHARE_LIMBS {
            let r = first + t;
            for m in 0..SHARE_LIMBS {
                ext[r][col(R) + m] = limbs[(m + t) % SHARE_LIMBS];
            }
            if t < SHARE_LIMBS {
                let limb = ((raw >> (LIMB_BITS * t)) & 0xffff) as u32;
                for b in 0..LIMB_BITS {
                    inputs[r][b] = F::from_u32((limb >> b) & 1);
                }
            }
        }
    };

    let mut nfs = Vec::new();
    for (i, ir) in lay.inputs.iter().enumerate() {
        let dat = input_data(&w.inputs[i], &asset, &w.scope);
        let key = dat.key(&w.scope);
        let last = ir.range + SHARE_LIMBS - 1;
        for r in ir.nk..=last {
            let e = &mut ext[r];
            e[col(D)] = F::from_bool(dat.d);
            e[col(K)] = F::from_bool(dat.k);
            e[col(C)..col(C) + DIGEST].copy_from_slice(&key);
        }
        inputs[ir.nk] = dat.nk_input;
        inputs[ir.pk] = pk_input(&dat.sk);
        inputs[ir.pair] = dat.pair_input;
        inputs[ir.pre] = dat.pre_input;
        inputs[ir.nkp] = dat.nkp_input(&w.scope);
        let pre = out(dat.pre_input);
        inputs[ir.cm1] = cm1_input(&pre, &asset);
        let c1 = out(inputs[ir.cm1]);
        let limbs = share_limbs(dat.shares);
        inputs[ir.cm][..DIGEST].copy_from_slice(&c1);
        inputs[ir.cm][DIGEST..].copy_from_slice(&share_block(dat.shares));
        if !dat.d {
            super::write_nonzero_witness(&dat.x, &mut ext[ir.cm][col(CM_NONZERO)..][..DIGEST]);
        }
        inputs[ir.nf][..DIGEST].copy_from_slice(&dat.x);
        inputs[ir.nf][DIGEST..].copy_from_slice(&key);
        nfs.push(compress(&dat.x, &key));
        // Path: leaf `x`, levels 0..31.
        let mut cur = dat.x;
        let (mut alo, mut ahi) = (
            F::from_u32(dat.index & 0xffff),
            F::from_u32(dat.index >> 16),
        );
        for r in ir.nk..ir.path {
            ext[r][col(ALO)] = alo;
            ext[r][col(AHI)] = ahi;
        }
        for level in 0..DEPTH {
            let r = ir.path + level;
            let bit = (dat.index >> level) & 1;
            let sib = &dat.path[level];
            let (a, b) = if bit == 0 { (&cur, sib) } else { (sib, &cur) };
            inputs[r][..DIGEST].copy_from_slice(a);
            inputs[r][DIGEST..].copy_from_slice(b);
            ext[r][col(BIT)] = F::from_u32(bit);
            if level < 16 {
                alo -= F::from_u32(bit << level);
            } else {
                ahi -= F::from_u32(bit << (level - 16));
            }
            ext[r][col(ALO)] = alo;
            ext[r][col(AHI)] = ahi;
            cur = compress(a, b);
        }
        range(&mut inputs, &mut ext, ir.cm, ir.range, limbs, dat.shares);
    }
    for (j, or) in lay.outputs.iter().enumerate() {
        let o = &w.outputs[j];
        inputs[or.cm1] = cm1_input(&o.pre, &asset);
        let c1 = out(inputs[or.cm1]);
        let limbs = share_limbs(o.shares);
        inputs[or.cm][..DIGEST].copy_from_slice(&c1);
        inputs[or.cm][DIGEST..].copy_from_slice(&share_block(o.shares));
        range(&mut inputs, &mut ext, or.cm, or.range, limbs, o.shares);
    }
    let pub_limbs = share_limbs(w.public_out);
    range(
        &mut inputs,
        &mut ext,
        lay.pub_range,
        lay.pub_range,
        pub_limbs,
        w.public_out,
    );

    // Running balance S: changes after each CM row.
    let mut s = [0i64; SHARE_LIMBS];
    let limb_i = |x: u128, k: usize| ((x >> (LIMB_BITS * k)) & 0xffff) as i64;
    let mut deltas = vec![[0i64; SHARE_LIMBS]; n];
    for (i, ir) in lay.inputs.iter().enumerate() {
        let sh = input_data(&w.inputs[i], &asset, &w.scope).shares;
        deltas[ir.cm] = core::array::from_fn(|k| limb_i(sh, k));
    }
    for (j, or) in lay.outputs.iter().enumerate() {
        deltas[or.cm] = core::array::from_fn(|k| -limb_i(w.outputs[j].shares, k));
    }
    for r in 0..n {
        for k in 0..SHARE_LIMBS {
            ext[r][col(S) + k] = F::from_i64(s[k]);
            s[k] += deltas[r][k];
        }
    }

    // CONS rows: carry bits over CONS and CONS2; z and inv on CONS2.
    let net: [i64; SHARE_LIMBS] = core::array::from_fn(|k| {
        let mut v = -limb_i(w.public_out, k);
        for input in &w.inputs {
            v += limb_i(input_data(input, &asset, &w.scope).shares, k);
        }
        for o in &w.outputs {
            v -= limb_i(o.shares, k);
        }
        v
    });
    // An unbalanced witness gets zero carry bits (the constraints then reject it).
    let bits = carry_bits(&net, CARRY_BITS, TransactAir::<N_IN, N_OUT>::CARRY_OFFSET)
        .unwrap_or_else(|| vec![0; CARRY_BITS * (SHARE_LIMBS - 1)]);
    for (j, v) in bits.iter().enumerate() {
        inputs[lay.cons + j / 16][j % 16] = F::from_u32(*v);
    }
    let sum: F = pub_limbs.iter().copied().sum();
    if sum != F::ZERO {
        aux[lay.cons2][Z_LANE] = F::ONE;
        aux[lay.cons2][INV_LANE] = sum.inverse();
    }
    // NEQ rows: 1 / (nf_i − nf_i') at the first differing lane.
    for (q, &(i, i2)) in lay.pairs.iter().enumerate() {
        if let Some(j) = (0..DIGEST).find(|&j| nfs[i][j] != nfs[i2][j]) {
            aux[lay.neq[q]][j] = (nfs[i][j] - nfs[i2][j]).inverse();
        }
    }

    // Compact proving grows only the masked rows. Never reserve a dense LDE here.
    let _ = extra_capacity_bits;
    let mut values = vec![F::ZERO; lay.rows * WIDTH];
    for (r, rows) in values.chunks_exact_mut(STEPS * WIDTH).enumerate() {
        write_block(rows, WIDTH, &inputs[r], &aux[r], &ext[r]);
    }
    RowMajorMatrix::new(values, WIDTH)
}
