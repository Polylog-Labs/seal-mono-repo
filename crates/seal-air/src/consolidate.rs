//! `ConsolidateAir<N_IN, N_OUT>`: the consolidation relation (docs/SPEC.md §6), composed
//! from the constraint modules. Layout and schedule: [`crate::trace::consolidate`].
//!
//! Emission order (the order a generated verifier will follow):
//! 1. permutation (148), every row;
//! 2. `bit` boolean;
//! 3. `PK` rows: shape, key lanes = `SK`, chain `pk` into the `PRE` row;
//! 4. `PRE` rows: tag, chain `pre` into the `CM1` row;
//! 5. `CM1` rows: shape, chain into the `CM` row;
//! 6. `CM` rows: limbs = `R`; input `CM` rows: `cm` into the next `R` unless dummy, dummy
//!    limbs zero;
//! 7. `NK` rows: shape (key from `SK`), `R ‖ nk` into the `NF` row;
//! 8. `NF` rows: public `nf` (selected by `alpha`), path level 0;
//! 9. transitions: path levels 1..31, index accumulators, balance, `SK ‖ asset`;
//! 10. root rows; keeps (`KEEP_IN`, `KEEP_R`); range rows; first row; output `cmOut`;
//!     `CONS`; `NEQ`.

use alloc::borrow::Cow;
use alloc::vec::Vec;

use p3_air::{Air, AirBuilder, BaseAir, WindowAccess};
use p3_field::PrimeCharacteristicRing;

use crate::F;
use crate::constraints::poseidon::{
    self, FullRoundConstants, P1Air, PartialRoundConstants, poseidon1_constants,
};
use crate::constraints::{merkle, note, public, register, value};
use crate::params::{ASSET_LIMBS, DIGEST, SCOPE_LEN, SHARE_LIMBS, SK_LEN};
pub use crate::trace::consolidate::*;
use crate::trace::poseidon::{input, output};

/// Quotient chunks of a ZK proof (degree-3 constraints, doubled by hiding).
pub const QUOTIENT_CHUNKS: usize = 8;

#[derive(Clone)]
pub struct ConsolidateAir<const N_IN: usize, const N_OUT: usize> {
    pub p1: P1Air,
    full: FullRoundConstants,
    partial: PartialRoundConstants,
    pub layout: Layout,
    periodic: Vec<Vec<F>>,
}

impl<const N_IN: usize, const N_OUT: usize> Default for ConsolidateAir<N_IN, N_OUT> {
    fn default() -> Self {
        Self::new()
    }
}

impl<const N_IN: usize, const N_OUT: usize> ConsolidateAir<N_IN, N_OUT> {
    pub fn new() -> Self {
        let (full, partial) = poseidon1_constants();
        let p1 = P1Air::new(full.clone(), partial.clone());
        let layout = Layout::new(N_IN, N_OUT);
        let periodic = layout.periodic_columns();
        Self {
            p1,
            full,
            partial,
            layout,
            periodic,
        }
    }

    /// The permutation constants, for trace generation.
    pub fn constants(&self) -> (&FullRoundConstants, &PartialRoundConstants) {
        (&self.full, &self.partial)
    }

    /// Carry offset: honest carries lie in `[−(N_OUT − 1), N_IN − 1]` (docs/SPEC.md §6.6).
    pub const CARRY_OFFSET: u32 = N_OUT as u32 - 1;
}

impl<const N_IN: usize, const N_OUT: usize> BaseAir<F> for ConsolidateAir<N_IN, N_OUT> {
    fn width(&self) -> usize {
        WIDTH
    }

    fn num_public_values(&self) -> usize {
        self.layout.pv.len
    }

    fn num_periodic_columns(&self) -> usize {
        self.periodic.len()
    }

    fn periodic_columns(&self) -> Cow<'_, [Vec<F>]> {
        Cow::Borrowed(&self.periodic)
    }
}

fn arr<T: Copy, const N: usize>(row: &[T], off: usize) -> [T; N] {
    core::array::from_fn(|j| row[off + j])
}

impl<AB: AirBuilder<F = F>, const N_IN: usize, const N_OUT: usize> Air<AB>
    for ConsolidateAir<N_IN, N_OUT>
{
    fn eval(&self, builder: &mut AB) {
        poseidon::enforce(builder, &self.p1);

        let lay = &self.layout;
        let (ps, pvl) = (&lay.per, &lay.pv);
        let main = builder.main();
        let l = main.current_slice();
        let n = main.next_slice();
        let pv: Vec<AB::PublicVar> = builder.public_values().to_vec();
        let per: Vec<AB::PeriodicVar> = builder.periodic_values().to_vec();

        let (in_l, out_l, in_n) = (input(l), output(l), input(n));
        let d = l[D];
        let (r_l, r_n) = (&l[R..R + SHARE_LIMBS], &n[R..R + SHARE_LIMBS]);
        let (s_l, s_n) = (&l[S..S + SHARE_LIMBS], &n[S..S + SHARE_LIMBS]);
        let r_arr: [AB::Var; DIGEST] = arr(l, R);
        let sk: [AB::Var; SK_LEN] = arr(l, SK);
        let asset: [AB::Var; ASSET_LIMBS] = arr(l, ASSET);
        let alpha: Vec<AB::PeriodicVar> = ps.alpha.iter().map(|&c| per[c]).collect();
        let nf_pv: Vec<&[AB::PublicVar]> = pvl.nf.iter().map(|&o| &pv[o..o + DIGEST]).collect();

        merkle::enforce_bit(builder, l[BIT]);

        {
            let mut b = builder.when(per[ps.pk]);
            note::enforce_pk_row(&mut b, &in_l);
            note::enforce_chain(&mut b, &sk, &in_l[1..1 + SK_LEN]);
            note::enforce_chain(&mut b, &out_l, &in_n[1..1 + DIGEST]);
        }
        {
            let mut b = builder.when(per[ps.pre]);
            note::enforce_pre_row(&mut b, &in_l);
            note::enforce_chain(&mut b, &out_l, &in_n[1..1 + DIGEST]);
        }
        {
            let mut b = builder.when(per[ps.cm1]);
            note::enforce_cm1_row(&mut b, &in_l, &asset);
            note::enforce_chain(&mut b, &out_l, &in_n[..DIGEST]);
        }
        {
            let mut b = builder.when(per[ps.cm]);
            note::enforce_chain(&mut b, &r_arr, &in_l[DIGEST..]);
        }
        {
            let mut b = builder.when(per[ps.cmi]);
            note::enforce_chain_unless(&mut b, d, &out_l, r_n);
            note::enforce_nonzero_commitment(&mut b, d, &out_l, &arr(l, CM_NONZERO));
            value::enforce_zero_when(&mut b, d, r_l);
        }
        {
            let mut b = builder.when(per[ps.nk]);
            let scope = &pv[pvl.scope..pvl.scope + SCOPE_LEN];
            note::enforce_nk_row_key(&mut b, &in_l, d, (l[ALO], l[AHI]), &sk, scope);
            note::enforce_chain(&mut b, &r_arr, &in_n[..DIGEST]);
            note::enforce_chain(&mut b, &out_l, &in_n[DIGEST..]);
        }
        {
            let mut b = builder.when(per[ps.nf]);
            public::enforce_digest_selected(&mut b, &out_l, &alpha, &nf_pv);
            merkle::enforce_path_step(&mut b, n[BIT], &arr(&in_l, 0), &in_n);
        }
        {
            let mut sigma: AB::Expr = per[ps.cmi].into();
            for &c in &ps.cmo {
                sigma -= per[c].into();
            }
            let mut b = builder.when_transition();
            merkle::enforce_path_link(&mut b, per[ps.t], n[BIT], &out_l, &in_n);
            merkle::enforce_index_carry(
                &mut b,
                per[ps.keep_in],
                l[ALO],
                n[ALO],
                per[ps.wlo],
                n[BIT],
            );
            merkle::enforce_index_carry(
                &mut b,
                per[ps.keep_in],
                l[AHI],
                n[AHI],
                per[ps.whi],
                n[BIT],
            );
            value::enforce_accumulate_by(&mut b, s_l, s_n, sigma, r_l);
            register::enforce_keep(&mut b, &l[SK..CM_NONZERO], &n[SK..CM_NONZERO]);
        }
        {
            let mut b = builder.when(per[ps.root]);
            public::enforce_digest_gated(
                &mut b,
                AB::Expr::ONE - d.into(),
                &out_l,
                &pv[pvl.root..pvl.root + DIGEST],
            );
            merkle::enforce_index_consumed(&mut b, l[ALO], l[AHI]);
        }
        {
            let mut b = builder.when(per[ps.keep_in]);
            register::enforce_keep(&mut b, &l[D..R], &n[D..R]);
        }
        {
            let mut b = builder.when(per[ps.keep_r]);
            register::enforce_keep(&mut b, r_l, r_n);
        }
        {
            let mut b = builder.when(per[ps.range]);
            value::enforce_range_row(&mut b, &in_l, r_l, r_n);
        }
        {
            let mut b = builder.when_first_row();
            for m in 0..SHARE_LIMBS {
                b.assert_zero(s_l[m]);
            }
        }
        for j in 0..N_OUT {
            let mut b = builder.when(per[ps.cmo[j]]);
            public::enforce_digest(&mut b, &out_l, &pv[pvl.cm_out[j]..pvl.cm_out[j] + DIGEST]);
        }
        {
            // Carry bits: this row's 16 lanes, then the next row's.
            let bits: Vec<AB::Var> = in_l
                .iter()
                .chain(in_n.iter())
                .copied()
                .take(CARRY_BITS * (SHARE_LIMBS - 1))
                .collect();
            let mut b = builder.when(per[ps.cons]);
            value::enforce_conservation_bits(
                &mut b,
                s_l,
                None,
                &bits,
                CARRY_BITS,
                Self::CARRY_OFFSET,
            );
        }
        {
            let mut b = builder.when(per[ps.neq]);
            public::enforce_distinct_selected(&mut b, &in_l[..DIGEST], &alpha, &nf_pv);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::shape;

    #[test]
    fn count_and_degree() {
        let (count, degree) = shape(&ConsolidateAir::<8, 1>::new());
        std::println!("ConsolidateAir<8, 1>: {count} constraints, degree {degree}, width {WIDTH}");
        assert_eq!(degree, 3);
        assert_eq!(count, 394);
        // Only the number of output bindings depends on the shape.
        assert_eq!(shape(&ConsolidateAir::<4, 2>::new()), (394 + 8, 3));
    }
}
