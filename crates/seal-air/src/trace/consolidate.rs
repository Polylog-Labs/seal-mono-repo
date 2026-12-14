//! `ConsolidateAir<N_IN, N_OUT>` layout (docs/SPEC.md §6.4, §5.5): columns, row schedule,
//! public values and periodic selectors.
//!
//! The trace is `N_IN` blocks of 64 rows. Block b holds input b, then an output segment (output
//! b if b < N_OUT, otherwise an unpublished phantom), then four `NEQ` rows; the last block's
//! final two rows check conservation. Every row type therefore sits at the same offset in every
//! block, so all but `N_OUT + N_IN + 1` selectors have period 64.

use alloc::vec;
use alloc::vec::Vec;

use p3_field::PrimeCharacteristicRing;

use crate::F;
use crate::constraints::merkle::level_weights;
use crate::params::{ASSET_LIMBS, DEPTH, DIGEST, SCOPE_LEN, SHARE_LIMBS, SK_WORDS};
use crate::trace::blake3::{STEPS, WIDTH as HASH_WIDTH};

pub const BIT: usize = HASH_WIDTH;
pub const ALO: usize = HASH_WIDTH + 1;
pub const AHI: usize = HASH_WIDTH + 2;
/// Dummy bit of the current input.
pub const D: usize = HASH_WIDTH + 3;
/// Share limbs of the current note (rotated on range rows); on an input's `NK` row, `X` (the
/// note commitment, or `rho` for a dummy).
pub const R: usize = HASH_WIDTH + 4;
/// Running `Σ in − Σ out` per limb.
pub const S: usize = R + DIGEST;
/// The spending key, constant over the trace.
pub const SK: usize = S + SHARE_LIMBS;
/// The private asset id, constant over the trace.
pub const ASSET: usize = SK + SK_WORDS;
/// Nonzero commitment witness on the input commitment row.
pub const CM_NONZERO: usize = ASSET + ASSET_LIMBS;
pub const WIDTH: usize = CM_NONZERO + DIGEST;

/// Rows per block.
pub const BLOCK: usize = 64;

/// Offsets inside a block.
pub mod row {
    use crate::params::{DEPTH, SHARE_LIMBS};
    /// Input: 8 range rows, PK, PRE, CM1, CM, NK, NF, 32 path rows.
    pub const IN_RANGE: usize = 0;
    pub const IN_PK: usize = IN_RANGE + SHARE_LIMBS;
    pub const IN_PRE: usize = IN_PK + 1;
    pub const IN_CM1: usize = IN_PRE + 1;
    pub const IN_CM: usize = IN_CM1 + 1;
    pub const NK: usize = IN_CM + 1;
    pub const NF: usize = NK + 1;
    /// Path level l is `PATH + l`.
    pub const PATH: usize = NF + 1;
    pub const ROOT: usize = PATH + DEPTH - 1;
    /// Output (or phantom): 8 range rows, PK, PRE, CM1, CM.
    pub const OUT_RANGE: usize = ROOT + 1;
    pub const OUT_PK: usize = OUT_RANGE + SHARE_LIMBS;
    pub const OUT_PRE: usize = OUT_PK + 1;
    pub const OUT_CM1: usize = OUT_PRE + 1;
    pub const OUT_CM: usize = OUT_CM1 + 1;
    /// Four `NEQ` rows.
    pub const NEQ: usize = OUT_CM + 1;
    pub const NEQ_PER_BLOCK: usize = 4;
    /// Conservation (last block only): carry bits in this row's and the next row's lanes.
    pub const CONS: usize = NEQ + NEQ_PER_BLOCK;
}

/// Carry bits per limb boundary (docs/SPEC.md §6.6).
pub const CARRY_BITS: usize = 3;

/// Public value offsets: `root ‖ nf[N_IN] ‖ cmOut[N_OUT] ‖ ctx`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PvLayout {
    pub root: usize,
    pub nf: Vec<usize>,
    pub cm_out: Vec<usize>,
    pub ctx: usize,
    /// The pool's scope (docs/SPEC.md §1.6, §6.2).
    pub scope: usize,
    pub len: usize,
}

impl PvLayout {
    pub fn new(n_in: usize, n_out: usize) -> Self {
        let nf = (0..n_in).map(|i| DIGEST * (1 + i)).collect();
        let cm_out = (0..n_out).map(|j| DIGEST * (1 + n_in + j)).collect();
        let ctx = DIGEST * (1 + n_in + n_out);
        let scope = ctx + 8;
        Self {
            root: 0,
            nf,
            cm_out,
            ctx,
            scope,
            len: scope + SCOPE_LEN,
        }
    }
}

/// Periodic column indices. The first 15 have period [`BLOCK`]; `cmo`, `cons` and `alpha` span
/// the whole trace.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PeriodicLayout {
    pub range: usize,
    pub pk: usize,
    pub pre: usize,
    pub cm1: usize,
    /// Every `CM` row (input and output segments).
    pub cm: usize,
    /// Input `CM` rows; also the `+1` of the running balance.
    pub cmi: usize,
    pub nk: usize,
    pub nf: usize,
    /// Transitions into path levels 1..31.
    pub t: usize,
    pub root: usize,
    pub wlo: usize,
    pub whi: usize,
    /// Transitions from an input's `CM` row to its root row.
    pub keep_in: usize,
    /// Transitions from a `PK` row to its `CM` row.
    pub keep_r: usize,
    pub neq: usize,
    /// Per output: its `CM` row (also the `−1` of the running balance).
    pub cmo: Vec<usize>,
    pub cons: usize,
    /// Per input: 1 on its `NF` row; on a `NEQ` row for the pair (i, i'), +1 for i and −1 for i'.
    pub alpha: Vec<usize>,
    pub len: usize,
}

/// The whole schedule.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Layout {
    pub n_in: usize,
    pub n_out: usize,
    pub rows: usize,
    /// The pair checked on each `NEQ` row (`NEQ_PER_BLOCK` rows per block, in block order):
    /// every pair i < i' in lexicographic order, then repeats from the first pair.
    pub neq_pairs: Vec<(usize, usize)>,
    /// The `CONS` row (its next row holds the remaining carry bits).
    pub cons: usize,
    pub pv: PvLayout,
    pub per: PeriodicLayout,
}

impl Layout {
    pub fn new(n_in: usize, n_out: usize) -> Self {
        assert!(
            matches!(n_in, 2 | 4 | 8) && n_out >= 1 && n_out <= n_in && n_in + n_out <= 9,
            "ConsolidateAir supports N_IN in {{2, 4, 8}}, 1 <= N_OUT <= N_IN, N_IN + N_OUT <= 9"
        );
        let rows = n_in * BLOCK * STEPS;
        let pairs: Vec<(usize, usize)> = (0..n_in)
            .flat_map(|i| (i + 1..n_in).map(move |i2| (i, i2)))
            .collect();
        let n_neq = n_in * row::NEQ_PER_BLOCK;
        assert!(pairs.len() <= n_neq);
        let neq_pairs = (0..n_neq).map(|q| pairs[q % pairs.len()]).collect();
        let cons = (n_in - 1) * BLOCK + row::CONS;

        let mut idx = 0;
        let mut next = || {
            idx += 1;
            idx - 1
        };
        let (range, pk, pre, cm1, cm, cmi, nk, nf, t, root, wlo, whi, keep_in, keep_r, neq) = (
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
            next(),
            next(),
            next(),
        );
        let cmo = (0..n_out).map(|_| next()).collect();
        let cons_p = next();
        let alpha = (0..n_in).map(|_| next()).collect();
        let per = PeriodicLayout {
            range,
            pk,
            pre,
            cm1,
            cm,
            cmi,
            nk,
            nf,
            t,
            root,
            wlo,
            whi,
            keep_in,
            keep_r,
            neq,
            cmo,
            cons: cons_p,
            alpha,
            len: idx,
        };
        Self {
            n_in,
            n_out,
            rows,
            neq_pairs,
            cons,
            pv: PvLayout::new(n_in, n_out),
            per,
        }
    }

    /// Row of `offset` in block `b`.
    pub fn at(b: usize, offset: usize) -> usize {
        b * BLOCK + offset
    }

    /// The `NEQ` row of index q.
    pub fn neq_row(q: usize) -> usize {
        Self::at(q / row::NEQ_PER_BLOCK, row::NEQ + q % row::NEQ_PER_BLOCK)
    }

    /// The periodic columns: the block selectors of length [`BLOCK`], the others of length
    /// `rows`.
    pub fn periodic_columns(&self) -> Vec<Vec<F>> {
        let p = &self.per;
        let mut cols = vec![Vec::new(); p.len];
        for c in [
            p.range, p.pk, p.pre, p.cm1, p.cm, p.cmi, p.nk, p.nf, p.t, p.root, p.wlo, p.whi,
            p.keep_in, p.keep_r, p.neq,
        ] {
            cols[c] = vec![F::ZERO; BLOCK];
        }
        for &c in p.cmo.iter().chain(p.alpha.iter()).chain([&p.cons]) {
            cols[c] = vec![F::ZERO; self.rows / STEPS];
        }
        let mut set = |c: usize, r: usize, v: F| cols[c][r] = v;
        use row::*;
        for r in (IN_RANGE..IN_RANGE + SHARE_LIMBS).chain(OUT_RANGE..OUT_RANGE + SHARE_LIMBS) {
            set(p.range, r, F::ONE);
        }
        for (c, a, b) in [
            (p.pk, IN_PK, OUT_PK),
            (p.pre, IN_PRE, OUT_PRE),
            (p.cm1, IN_CM1, OUT_CM1),
            (p.cm, IN_CM, OUT_CM),
        ] {
            set(c, a, F::ONE);
            set(c, b, F::ONE);
        }
        for r in (IN_PK..IN_CM).chain(OUT_PK..OUT_CM) {
            set(p.keep_r, r, F::ONE);
        }
        set(p.cmi, IN_CM, F::ONE);
        set(p.nk, NK, F::ONE);
        set(p.nf, NF, F::ONE);
        for level in 0..DEPTH {
            // The transition into path level `level` is read at the row before it.
            let r = PATH + level - 1;
            if level >= 1 {
                set(p.t, r, F::ONE);
            }
            let (lo, hi) = level_weights(level);
            set(p.wlo, r, F::from_u32(lo));
            set(p.whi, r, F::from_u32(hi));
        }
        set(p.root, ROOT, F::ONE);
        for r in IN_CM..ROOT {
            set(p.keep_in, r, F::ONE);
        }
        for r in NEQ..NEQ + NEQ_PER_BLOCK {
            set(p.neq, r, F::ONE);
        }
        for j in 0..self.n_out {
            set(p.cmo[j], Self::at(j, OUT_CM), F::ONE);
        }
        set(p.cons, self.cons, F::ONE);
        for i in 0..self.n_in {
            set(p.alpha[i], Self::at(i, NF), F::ONE);
        }
        for (q, &(i, i2)) in self.neq_pairs.iter().enumerate() {
            let r = Self::neq_row(q);
            set(p.alpha[i], r, F::ONE);
            set(p.alpha[i2], r, F::NEG_ONE);
        }
        cols
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn eight_by_one_fits_16384_rows() {
        assert_eq!(row::ROOT, 45);
        assert_eq!(row::OUT_CM, 57);
        assert_eq!(row::CONS + 1, BLOCK - 1);
        assert_eq!(WIDTH, 418);
        let l = Layout::new(8, 1);
        assert_eq!(l.rows, 16384);
        assert_eq!(l.cons, 7 * 64 + 62);
        assert_eq!(l.pv.len, 173);
        assert_eq!((l.pv.nf[7], l.pv.cm_out[0], l.pv.ctx), (128, 144, 160));
        assert_eq!(l.per.len, 15 + 1 + 1 + 8);
        // Every pair of the 28 is checked; the last 4 NEQ rows repeat the first pairs.
        assert_eq!(l.neq_pairs.len(), 32);
        let mut uniq = l.neq_pairs.clone();
        uniq.sort_unstable();
        uniq.dedup();
        assert_eq!(uniq.len(), 28);
        let per = l.periodic_columns();
        let blk: Vec<&Vec<F>> = per.iter().filter(|c| c.len() == BLOCK).collect();
        assert_eq!(blk.len(), 15);
        assert!(per.iter().all(|c| c.len() == BLOCK || c.len() == 512));
        // No selector fires on a block's last row, so none on the wrap-around transition.
        assert!(per.iter().all(|c| c[c.len() - 1] == F::ZERO));
        let nonzero = |c: &Vec<F>| c.iter().filter(|v| **v != F::ZERO).count();
        let n_blk: usize = blk.iter().map(|c| nonzero(c)).sum();
        let n_full: usize = per.iter().filter(|c| c.len() == 512).map(nonzero).sum();
        // range, pk/pre/cm1/cm, keep_r, cmi, nk, nf, t, root, wlo, whi, keep_in, neq.
        assert_eq!(n_blk, 16 + 8 + 6 + 1 + 1 + 1 + 31 + 1 + 16 + 16 + 34 + 4);
        // cmo, cons, alpha on NF rows and on the 32 NEQ rows.
        assert_eq!(n_full, 1 + 1 + 8 + 2 * 32);
    }

    #[test]
    fn smaller_shapes() {
        let l = Layout::new(2, 1);
        assert_eq!(
            (l.rows, l.pv.len, l.neq_pairs.len()),
            (4096, 16 + 32 + 16 + 8 + 5, 8)
        );
        assert!(l.neq_pairs.iter().all(|&p| p == (0, 1)));
        let l = Layout::new(4, 4);
        assert_eq!((l.rows, l.pv.len), (8192, 16 + 64 + 64 + 8 + 5));
    }

    #[test]
    #[should_panic]
    fn nine_terms_at_most() {
        Layout::new(8, 2);
    }
}
