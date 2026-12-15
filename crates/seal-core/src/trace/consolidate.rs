//! `ConsolidateAir` witness, public values and trace (docs/SPEC.md §6; layout:
//! `seal_air::trace::consolidate`).

use p3_field::{Field, PrimeCharacteristicRing};
use p3_matrix::dense::RowMajorMatrix;

use crate::hash::{BLOCK_LIMBS, Block};
use crate::note::share_block;
use seal_air::consolidate::{
    AHI, ALO, ASSET, BIT, CARRY_BITS, CM_NONZERO, ConsolidateAir, D, Layout, R, S, SK, WIDTH, row,
};
use seal_air::constraints::value::carry_bits;
use seal_air::params::{BLIND_LEN, DEPTH, DIGEST, LIMB_BITS, SHARE_LIMBS, TAG_NF, TAG_NF_DUMMY};
use seal_air::trace::blake3::{STEPS, WIDTH as HASH_WIDTH, write_block};

use crate::F;
use crate::hash::{Digest, ZEROS, compress};
use crate::note::{
    Asset, Note, Owner, Scope, Sk, cm1_input, commitment, nk_input, out, pk, pk_input, share_limbs,
};

/// One input of a consolidation proof. Every input is spent by the proof's single key.
#[derive(Clone, Debug)]
pub enum Input {
    /// A note in the tree.
    Note {
        note: Note,
        index: u32,
        path: Box<[Digest; DEPTH]>,
    },
    /// A disabled input: a dummy nullifier `H(TAG_NF_DUMMY ‖ sk ‖ rho)`, no membership.
    Dummy { rho: Digest },
}

/// The output: a note of the spender, `pre = H(TAG_PRE ‖ pk(sk) ‖ blind)`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Output {
    pub blind: [F; BLIND_LEN],
    pub shares: u128,
}

#[derive(Clone, Debug)]
pub struct ConsolidateWitness<const N_IN: usize, const N_OUT: usize> {
    pub asset: Asset,
    pub root: Digest,
    pub sk: Sk,
    pub inputs: [Input; N_IN],
    pub outputs: [Output; N_OUT],
    pub ctx: [F; 8],
    /// The pool's scope (docs/SPEC.md §1.6, §6.2).
    pub scope: Scope,
}

impl Output {
    /// The output's precommitment under `sk`.
    pub fn owner(&self, sk: &Sk) -> Owner {
        Owner {
            pk: pk(sk),
            blind: self.blind,
        }
    }

    /// The output note.
    pub fn note(&self, sk: &Sk, asset: &Asset) -> Note {
        Note {
            asset: *asset,
            shares: self.shares,
            owner: self.owner(sk),
        }
    }
}

/// Per-input values the trace needs.
struct InputData {
    d: bool,
    pre_input: Block,
    shares: u128,
    nk_input: Block,
    x: Digest,
    index: u32,
    path: [Digest; DEPTH],
}

fn input_data(input: &Input, sk: &Sk, asset: &Asset, scope: &Scope) -> InputData {
    match input {
        Input::Note { note, index, path } => InputData {
            d: false,
            pre_input: note.owner.pre_input(),
            shares: note.shares,
            nk_input: nk_input(TAG_NF, sk, *index, scope),
            // The commitment under the proof's asset (equal to `note.commitment()` when the
            // note has that asset; otherwise membership fails).
            x: commitment(&note.owner.pre(), asset, note.shares),
            index: *index,
            path: **path,
        },
        Input::Dummy { rho } => InputData {
            // A chain owned by `sk` with zero shares; the path is unused.
            d: true,
            pre_input: Owner {
                pk: pk(sk),
                blind: [F::ZERO; BLIND_LEN],
            }
            .pre_input(),
            shares: 0,
            nk_input: nk_input(TAG_NF_DUMMY, sk, 0, scope),
            x: *rho,
            index: 0,
            path: core::array::from_fn(|l| ZEROS[l]),
        },
    }
}

/// `nf_i` of an input.
pub fn input_nullifier(input: &Input, sk: &Sk, asset: &Asset, scope: &Scope) -> Digest {
    let d = input_data(input, sk, asset, scope);
    compress(&d.x, &out(d.nk_input))
}

/// Public values: `root ‖ nf[N_IN] ‖ cmOut[N_OUT] ‖ ctx`.
pub fn public_values<const N_IN: usize, const N_OUT: usize>(
    w: &ConsolidateWitness<N_IN, N_OUT>,
) -> Vec<F> {
    let mut pv = w.root.to_vec();
    for i in &w.inputs {
        pv.extend(input_nullifier(i, &w.sk, &w.asset, &w.scope));
    }
    for o in &w.outputs {
        pv.extend(o.note(&w.sk, &w.asset).commitment());
    }
    pv.extend(w.ctx);
    pv.extend(w.scope);
    pv
}

/// The `rows × WIDTH` trace. `extra_capacity_bits` reserves room for the LDE.
pub fn generate_trace<const N_IN: usize, const N_OUT: usize>(
    air: &ConsolidateAir<N_IN, N_OUT>,
    w: &ConsolidateWitness<N_IN, N_OUT>,
    extra_capacity_bits: usize,
) -> RowMajorMatrix<F> {
    let lay: &Layout = &air.layout;
    let n = lay.rows / STEPS;
    let mut aux = vec![[F::ZERO; 16]; n];
    const EXT: usize = WIDTH - HASH_WIDTH;
    let mut inputs = vec![[F::ZERO; BLOCK_LIMBS]; n];
    let mut ext = vec![[F::ZERO; EXT]; n];
    let col = |c: usize| c - HASH_WIDTH;
    let (asset, sk) = (w.asset, w.sk);
    for e in ext.iter_mut() {
        crate::hash::write_words(&mut e[col(SK)..col(SK) + DIGEST], &sk);
        e[col(ASSET)..col(ASSET) + 6].copy_from_slice(&asset);
    }
    // A note segment from its first range row: the bits of limb t and `R` rotated t times on
    // range row t, then `R` held up to the `CM` row; `PK`, `PRE`, `CM1`, `CM` inputs.
    let note_rows = |inputs: &mut Vec<Block>,
                     ext: &mut Vec<[F; EXT]>,
                     first: usize,
                     pre_input: Block,
                     shares: u128| {
        let limbs = share_limbs(shares);
        for t in 0..SHARE_LIMBS {
            let r = first + t;
            for m in 0..SHARE_LIMBS {
                ext[r][col(R) + m] = limbs[(m + t) % SHARE_LIMBS];
            }
            let limb = ((shares >> (LIMB_BITS * t)) & 0xffff) as u32;
            for b in 0..LIMB_BITS {
                inputs[r][b] = F::from_u32((limb >> b) & 1);
            }
        }
        let (pk_r, cm_r) = (first + SHARE_LIMBS, first + SHARE_LIMBS + 3);
        for r in pk_r..=cm_r {
            ext[r][col(R)..col(R) + SHARE_LIMBS].copy_from_slice(&limbs);
        }
        inputs[pk_r] = pk_input(&sk);
        inputs[pk_r + 1] = pre_input;
        let cm1 = cm1_input(&out(pre_input), &asset);
        inputs[pk_r + 2] = cm1;
        inputs[cm_r][..DIGEST].copy_from_slice(&out(cm1));
        inputs[cm_r][DIGEST..].copy_from_slice(&share_block(shares));
    };

    let mut nfs = Vec::new();
    let mut deltas = vec![[0i64; SHARE_LIMBS]; n];
    let limb_i = |x: u128, k: usize| ((x >> (LIMB_BITS * k)) & 0xffff) as i64;
    for b in 0..N_IN {
        let at = |o: usize| Layout::at(b, o);
        let dat = input_data(&w.inputs[b], &sk, &asset, &w.scope);
        note_rows(
            &mut inputs,
            &mut ext,
            at(row::IN_RANGE),
            dat.pre_input,
            dat.shares,
        );
        if !dat.d {
            super::write_nonzero_witness(
                &dat.x,
                &mut ext[at(row::IN_CM)][col(CM_NONZERO)..][..DIGEST],
            );
        }
        deltas[at(row::IN_CM)] = core::array::from_fn(|k| limb_i(dat.shares, k));
        let nk = out(dat.nk_input);
        for r in at(row::IN_CM)..=at(row::ROOT) {
            ext[r][col(D)] = F::from_bool(dat.d);
        }
        inputs[at(row::NK)] = dat.nk_input;
        ext[at(row::NK)][col(R)..col(R) + DIGEST].copy_from_slice(&dat.x);
        inputs[at(row::NF)][..DIGEST].copy_from_slice(&dat.x);
        inputs[at(row::NF)][DIGEST..].copy_from_slice(&nk);
        nfs.push(compress(&dat.x, &nk));
        // Path: leaf `x`, levels 0..31.
        let mut cur = dat.x;
        let (mut alo, mut ahi) = (
            F::from_u32(dat.index & 0xffff),
            F::from_u32(dat.index >> 16),
        );
        for r in at(row::IN_CM)..at(row::PATH) {
            ext[r][col(ALO)] = alo;
            ext[r][col(AHI)] = ahi;
        }
        for level in 0..DEPTH {
            let r = at(row::PATH + level);
            let bit = (dat.index >> level) & 1;
            let sib = &dat.path[level];
            let (a, c) = if bit == 0 { (&cur, sib) } else { (sib, &cur) };
            inputs[r][..DIGEST].copy_from_slice(a);
            inputs[r][DIGEST..].copy_from_slice(c);
            ext[r][col(BIT)] = F::from_u32(bit);
            if level < 16 {
                alo -= F::from_u32(bit << level);
            } else {
                ahi -= F::from_u32(bit << (level - 16));
            }
            ext[r][col(ALO)] = alo;
            ext[r][col(AHI)] = ahi;
            cur = compress(a, c);
        }
        // The output segment: output b, or an unpublished zero-share phantom of the spender.
        let o = w.outputs.get(b).copied().unwrap_or(Output {
            blind: [F::ZERO; BLIND_LEN],
            shares: 0,
        });
        note_rows(
            &mut inputs,
            &mut ext,
            at(row::OUT_RANGE),
            o.owner(&sk).pre_input(),
            o.shares,
        );
        if b < N_OUT {
            deltas[at(row::OUT_CM)] = core::array::from_fn(|k| -limb_i(o.shares, k));
        }
    }

    // Running balance S: changes after each published CM row.
    let mut s = [0i64; SHARE_LIMBS];
    for r in 0..n {
        for k in 0..SHARE_LIMBS {
            ext[r][col(S) + k] = F::from_i64(s[k]);
            s[k] += deltas[r][k];
        }
    }
    // CONS: carry bits in this row's lanes, then the next row's. An unbalanced witness gets
    // zero bits (the constraints then reject it).
    let width = CARRY_BITS * (SHARE_LIMBS - 1);
    let bits = carry_bits(&s, CARRY_BITS, ConsolidateAir::<N_IN, N_OUT>::CARRY_OFFSET)
        .unwrap_or_else(|| vec![0; width]);
    for (j, v) in bits.iter().enumerate() {
        inputs[lay.cons + j / 16][j % 16] = F::from_u32(*v);
    }
    // NEQ rows: 1 / (nf_i − nf_i') at the first differing lane.
    for (q, &(i, i2)) in lay.neq_pairs.iter().enumerate() {
        if let Some(j) = (0..DIGEST).find(|&j| nfs[i][j] != nfs[i2][j]) {
            aux[Layout::neq_row(q)][j] = (nfs[i][j] - nfs[i2][j]).inverse();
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
