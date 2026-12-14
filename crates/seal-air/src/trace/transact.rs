//! `TransactAir<N_IN, N_OUT>` layout (docs/SPEC.md §2.4, §2.5): columns, row schedule,
//! public values and periodic selectors.

use alloc::vec;
use alloc::vec::Vec;

use p3_field::PrimeCharacteristicRing;

use crate::F;
use crate::constraints::merkle::level_weights;
use crate::params::{ASSET_LIMBS, DEPTH, DIGEST, SCOPE_LEN, SHARE_LIMBS};
use crate::trace::blake3::{STEPS, WIDTH as HASH_WIDTH};

pub const BIT: usize = HASH_WIDTH;
pub const ALO: usize = HASH_WIDTH + 1;
pub const AHI: usize = HASH_WIDTH + 2;
/// Dummy bit of the current input.
pub const D: usize = HASH_WIDTH + 3;
/// Kind bit of the current input: 0 ordinary, 1 pending (docs/SPEC.md §1.7).
pub const K: usize = HASH_WIDTH + 4;
/// The current note's share limbs.
pub const R: usize = HASH_WIDTH + 5;
/// Running `Σ in − Σ out` per limb.
pub const S: usize = R + SHARE_LIMBS;
/// The current input's nullifier key: `nk` (ordinary) or `nkPend` (pending).
pub const C: usize = S + SHARE_LIMBS;
/// The private asset id, constant over the trace.
pub const ASSET: usize = C + DIGEST;
/// Nonzero commitment witness on the input commitment row.
pub const CM_NONZERO: usize = ASSET + ASSET_LIMBS;
pub const WIDTH: usize = CM_NONZERO + DIGEST;

/// Rows of an input segment: NK, PK, PAIR, PRE, NKP, CM1, CM, NF, 32 path rows, 8 range rows.
pub const INPUT_ROWS: usize = 8 + DEPTH + SHARE_LIMBS;
/// Rows of an output segment: CM1, CM, 8 range rows.
pub const OUTPUT_ROWS: usize = 2 + SHARE_LIMBS;

/// Rows of one input segment.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InputRows {
    pub nk: usize,
    pub pk: usize,
    /// `compress(recipientPk, refundPk)`; for an ordinary note it only forwards `pk`.
    pub pair: usize,
    pub pre: usize,
    /// `out(TAG_NF_PEND ‖ pre ‖ scope ‖ idx_lo ‖ idx_hi)`, the pending key; forwards `pre`.
    pub nkp: usize,
    pub cm1: usize,
    pub cm: usize,
    pub nf: usize,
    /// Path level 0; level l is `path + l`, the root row is `path + 31`.
    pub path: usize,
    pub root: usize,
    pub range: usize,
}

/// Rows of one output segment.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct OutputRows {
    pub cm1: usize,
    pub cm: usize,
    pub range: usize,
}

/// Public value offsets.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PvLayout {
    pub root: usize,
    pub nf: Vec<usize>,
    pub cm_out: Vec<usize>,
    pub pub_asset: usize,
    pub public_out: usize,
    pub ctx: usize,
    /// The pool's scope (docs/SPEC.md §1.6).
    pub scope: usize,
    /// 1 when the proof refunds its pending inputs (docs/SPEC.md §1.7).
    pub refund: usize,
    pub len: usize,
}

impl PvLayout {
    pub fn new(n_in: usize, n_out: usize) -> Self {
        let nf = (0..n_in).map(|i| DIGEST + DIGEST * i).collect();
        let cm_out = (0..n_out).map(|j| DIGEST * (1 + n_in + j)).collect();
        let pub_asset = DIGEST * (1 + n_in + n_out);
        let public_out = pub_asset + ASSET_LIMBS;
        let ctx = public_out + SHARE_LIMBS;
        let scope = ctx + 8;
        let refund = scope + SCOPE_LEN;
        Self {
            root: 0,
            nf,
            cm_out,
            pub_asset,
            public_out,
            ctx,
            scope,
            refund,
            len: refund + 1,
        }
    }
}

/// Periodic column indices.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PeriodicLayout {
    pub nk: usize,
    pub pk: usize,
    pub pair: usize,
    pub pre: usize,
    pub nkp: usize,
    pub cm1: usize,
    /// +1 on input `CM` rows, −1 on output `CM` rows.
    pub sigma: usize,
    /// Input `CM` rows.
    pub cmi: usize,
    /// Transitions into path levels 1..31.
    pub t: usize,
    pub root: usize,
    pub wlo: usize,
    pub whi: usize,
    /// Transitions inside an input segment.
    pub keep_in: usize,
    /// Transitions from a `CM` row to the row before its first range row.
    pub keep_r: usize,
    pub range: usize,
    pub cons: usize,
    /// The second conservation row (the last 5 carry bits, `z` and `inv`).
    pub cons2: usize,
    /// Per input: `NF` rows.
    pub nf: Vec<usize>,
    /// Per output: `CM` rows.
    pub cmo: Vec<usize>,
    /// Per input pair (i < i'): its `NEQ` row.
    pub neq: Vec<usize>,
    pub len: usize,
}

/// The whole schedule.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Layout {
    pub n_in: usize,
    pub n_out: usize,
    pub rows: usize,
    pub inputs: Vec<InputRows>,
    pub outputs: Vec<OutputRows>,
    /// An idle row between the last output and the `publicOut` range rows: the last output's
    /// eighth rotation lands here, so the first `publicOut` range row's `R` is free.
    pub gap: usize,
    /// First `publicOut` range row.
    pub pub_range: usize,
    pub cons: usize,
    pub cons2: usize,
    /// `NEQ` rows, one per input pair `(i, i')`, i < i', in lexicographic order.
    pub neq: Vec<usize>,
    pub pairs: Vec<(usize, usize)>,
    pub pv: PvLayout,
    pub per: PeriodicLayout,
}

impl Layout {
    pub fn new(n_in: usize, n_out: usize) -> Self {
        // Carries are 3-bit signed over two rows (docs/SPEC.md §2.6, §6.6).
        assert!(
            n_in >= 1 && n_out >= 1 && n_in + n_out <= 8,
            "TransactAir supports N_IN + N_OUT <= 8"
        );
        let mut row = 0;
        let inputs: Vec<InputRows> = (0..n_in)
            .map(|_| {
                let b = row;
                row += INPUT_ROWS;
                InputRows {
                    nk: b,
                    pk: b + 1,
                    pair: b + 2,
                    pre: b + 3,
                    nkp: b + 4,
                    cm1: b + 5,
                    cm: b + 6,
                    nf: b + 7,
                    path: b + 8,
                    root: b + 8 + DEPTH - 1,
                    range: b + 8 + DEPTH,
                }
            })
            .collect();
        let outputs: Vec<OutputRows> = (0..n_out)
            .map(|_| {
                let b = row;
                row += OUTPUT_ROWS;
                OutputRows {
                    cm1: b,
                    cm: b + 1,
                    range: b + 2,
                }
            })
            .collect();
        let gap = row;
        row += 1;
        let pub_range = row;
        row += SHARE_LIMBS;
        let cons = row;
        let cons2 = row + 1;
        row += 2;
        let pairs: Vec<(usize, usize)> = (0..n_in)
            .flat_map(|i| (i + 1..n_in).map(move |i2| (i, i2)))
            .collect();
        let neq: Vec<usize> = (0..pairs.len()).map(|p| row + p).collect();
        row += pairs.len();
        let rows = STEPS * row.next_power_of_two();

        let mut idx = 0;
        let mut next = || {
            idx += 1;
            idx - 1
        };
        let (nk, pk, pair, pre, nkp, cm1, sigma, cmi, t, root, wlo, whi) = (
            next(),
            next(),
            next(),
            next(),
            next(),
            next(),
            next(),
            next(),
            next(),
            next(),
            next(),
            next(),
        );
        let (keep_in, keep_r, range, cons_p, cons2_p) = (next(), next(), next(), next(), next());
        let nf = (0..n_in).map(|_| next()).collect();
        let cmo = (0..n_out).map(|_| next()).collect();
        let neq_p = (0..pairs.len()).map(|_| next()).collect();
        let per = PeriodicLayout {
            nk,
            pk,
            pair,
            pre,
            nkp,
            cm1,
            sigma,
            cmi,
            t,
            root,
            wlo,
            whi,
            keep_in,
            keep_r,
            range,
            cons: cons_p,
            cons2: cons2_p,
            nf,
            cmo,
            neq: neq_p,
            len: idx,
        };
        Self {
            n_in,
            n_out,
            rows,
            inputs,
            outputs,
            gap,
            pub_range,
            cons,
            cons2,
            neq,
            pairs,
            pv: PvLayout::new(n_in, n_out),
            per,
        }
    }

    /// The periodic columns, each of length `rows`.
    pub fn periodic_columns(&self) -> Vec<Vec<F>> {
        let n = self.rows / STEPS;
        let p = &self.per;
        let mut cols = vec![vec![F::ZERO; n]; p.len];
        let mut set = |c: usize, r: usize, v: F| cols[c][r] = v;
        for (i, ir) in self.inputs.iter().enumerate() {
            set(p.nk, ir.nk, F::ONE);
            set(p.pk, ir.pk, F::ONE);
            set(p.pair, ir.pair, F::ONE);
            set(p.pre, ir.pre, F::ONE);
            set(p.nkp, ir.nkp, F::ONE);
            set(p.cm1, ir.cm1, F::ONE);
            set(p.sigma, ir.cm, F::ONE);
            set(p.cmi, ir.cm, F::ONE);
            set(p.nf[i], ir.nf, F::ONE);
            for level in 0..DEPTH {
                // The transition into path level `level` is read at the row before it.
                let r = ir.path + level - 1;
                if level >= 1 {
                    set(p.t, r, F::ONE);
                }
                let (lo, hi) = level_weights(level);
                set(p.wlo, r, F::from_u32(lo));
                set(p.whi, r, F::from_u32(hi));
            }
            set(p.root, ir.root, F::ONE);
            for r in ir.nk..ir.range + SHARE_LIMBS - 1 {
                set(p.keep_in, r, F::ONE);
            }
            for r in ir.cm..ir.range {
                set(p.keep_r, r, F::ONE);
            }
            for r in ir.range..ir.range + SHARE_LIMBS {
                set(p.range, r, F::ONE);
            }
        }
        for (j, or) in self.outputs.iter().enumerate() {
            set(p.cm1, or.cm1, F::ONE);
            set(p.sigma, or.cm, F::NEG_ONE);
            set(p.cmo[j], or.cm, F::ONE);
            set(p.keep_r, or.cm, F::ONE);
            for r in or.range..or.range + SHARE_LIMBS {
                set(p.range, r, F::ONE);
            }
        }
        for r in self.pub_range..self.pub_range + SHARE_LIMBS {
            set(p.range, r, F::ONE);
        }
        set(p.cons, self.cons, F::ONE);
        set(p.cons2, self.cons2, F::ONE);
        for (q, &r) in self.neq.iter().enumerate() {
            set(p.neq[q], r, F::ONE);
        }
        cols
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn two_by_three_fits_8192_rows() {
        let l = Layout::new(2, 3);
        assert_eq!(l.rows, 8192);
        assert_eq!(INPUT_ROWS, 48);
        assert_eq!(l.cons, 2 * INPUT_ROWS + 3 * OUTPUT_ROWS + 1 + SHARE_LIMBS);
        assert_eq!((l.cons, l.cons2), (135, 136));
        assert_eq!(l.neq, vec![137]);
        assert_eq!(l.pv.len, 124);
        assert_eq!(
            (
                l.pv.pub_asset,
                l.pv.public_out,
                l.pv.ctx,
                l.pv.scope,
                l.pv.refund
            ),
            (96, 102, 110, 118, 123)
        );
        assert_eq!(WIDTH, 411);
        assert_eq!(l.per.len, 17 + 2 + 3 + 1);
        // Selectors never fire on the wrap-around transition.
        let per = l.periodic_columns();
        assert!(per.iter().all(|c| c.len() == 256 && c[255] == F::ZERO));
        let nonzero: usize = per
            .iter()
            .map(|c| c.iter().filter(|v| **v != F::ZERO).count())
            .sum();
        std::println!(
            "TransactAir<2, 3>: {} periodic columns, {nonzero} nonzero",
            per.len()
        );
    }
}
