//! `TransactAir<N_IN, N_OUT>`: the transact relation (docs/SPEC.md §2), composed from
//! the constraint modules. Layout and schedule: [`crate::trace::transact`].
//!
//! Emission order (the order a generated verifier will follow):
//! 1. permutation (148), every row;
//! 2. `bit` boolean; `refund` boolean (first row);
//! 3. `NK` rows: shape with the scope, dummy and kind bits, the key into `C` unless pending,
//!    the same `sk` as the next (`PK`) row;
//! 4. `PK` rows: shape, link `pk` into the `PAIR` row (docs/SPEC.md §1.7);
//! 5. `PAIR` rows: select the owner lanes of the `PRE` row;
//! 6. `PRE` rows: tag by kind, chain `pre` into the `NKP` row;
//! 7. `NKP` rows: shape with the scope and the leaf index, the pending key into `C`, forward
//!    `pre` to `CM1`;
//! 8. `CM1` rows (shape, chain to `CM`), `CM` rows (limbs = `R`), input `CM` rows (chain to
//!    `NF` unless dummy, dummy limbs are zero, enabled commitment is nonzero);
//! 9. per input: `NF` rows (`C` lanes, public `nf`, path level 0);
//! 10. transitions: path levels 1..31, index accumulators, balance, asset;
//! 11. root rows; keeps (`KEEP_IN`, `KEEP_R`); range rows; first row; output `cmOut`;
//!     `CONS` (carries over `CONS` and `CONS2`); `CONS2` (`pubAsset`); `NEQ`.

use alloc::borrow::Cow;
use alloc::vec::Vec;

use p3_air::{Air, AirBuilder, BaseAir, WindowAccess};
use p3_field::PrimeCharacteristicRing;

use crate::F;
use crate::constraints::poseidon::{
    self, FullRoundConstants, P1Air, PartialRoundConstants, poseidon1_constants,
};
use crate::constraints::{merkle, note, public, register, value};
use crate::params::{ASSET_LIMBS, DIGEST, SCOPE_LEN, SHARE_LIMBS};
use crate::trace::poseidon::{input, output};
pub use crate::trace::transact::*;

/// Quotient chunks of a ZK proof (degree-3 constraints, doubled by hiding).
pub const QUOTIENT_CHUNKS: usize = 8;

/// Conservation carry bits per limb (docs/SPEC.md §2.6).
pub const CARRY_BITS: usize = 3;
/// Lanes of the `CONS2` row that hold `z` and `inv` of the `pubAsset` gadget.
pub const Z_LANE: usize = 14;
pub const INV_LANE: usize = 15;

#[derive(Clone)]
pub struct TransactAir<const N_IN: usize, const N_OUT: usize> {
    pub p1: P1Air,
    full: FullRoundConstants,
    partial: PartialRoundConstants,
    pub layout: Layout,
    periodic: Vec<Vec<F>>,
}

impl<const N_IN: usize, const N_OUT: usize> Default for TransactAir<N_IN, N_OUT> {
    fn default() -> Self {
        Self::new()
    }
}

impl<const N_IN: usize, const N_OUT: usize> TransactAir<N_IN, N_OUT> {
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

    /// A carry lies in `[−N_OUT, N_IN − 1]` (the payout counts as an output).
    pub const CARRY_OFFSET: u32 = N_OUT as u32;
}

impl<const N_IN: usize, const N_OUT: usize> BaseAir<F> for TransactAir<N_IN, N_OUT> {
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
    for TransactAir<N_IN, N_OUT>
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
        let (d, k) = (l[D], l[K]);
        let scope = &pv[pvl.scope..pvl.scope + SCOPE_LEN];
        let refund = pv[pvl.refund];
        let (r_l, r_n) = (&l[R..R + SHARE_LIMBS], &n[R..R + SHARE_LIMBS]);
        let (s_l, s_n) = (&l[S..S + SHARE_LIMBS], &n[S..S + SHARE_LIMBS]);
        let c_l: [AB::Var; DIGEST] = arr(l, C);
        let asset: [AB::Var; ASSET_LIMBS] = arr(l, ASSET);

        merkle::enforce_bit(builder, l[BIT]);
        builder.when_first_row().assert_bool(refund);

        {
            let mut b = builder.when(per[ps.nk]);
            note::enforce_nk_row(&mut b, &in_l, &out_l, (d, k), (l[ALO], l[AHI]), &c_l, scope);
            note::enforce_same_sk(&mut b, &in_l, &in_n);
        }
        {
            let mut b = builder.when(per[ps.pk]);
            note::enforce_pk_row(&mut b, &in_l);
            note::enforce_owner_link(&mut b, &out_l, &in_n, k, refund);
        }
        {
            let mut b = builder.when(per[ps.pair]);
            note::enforce_owner_select(&mut b, &in_l, &out_l, k, &in_n[1..1 + DIGEST]);
        }
        {
            let mut b = builder.when(per[ps.pre]);
            note::enforce_pre_row_kind(&mut b, &in_l, k);
            note::enforce_chain(&mut b, &out_l, &in_n[1..1 + DIGEST]);
        }
        {
            let mut b = builder.when(per[ps.nkp]);
            note::enforce_nkp_row(&mut b, &in_l, &out_l, k, (l[ALO], l[AHI]), &c_l, scope);
            note::enforce_chain(&mut b, &arr(&in_l, 1), &in_n[1..1 + DIGEST]);
        }
        {
            let mut b = builder.when(per[ps.cm1]);
            note::enforce_cm1_row(&mut b, &in_l, &asset);
            note::enforce_chain(&mut b, &out_l, &in_n[..DIGEST]);
        }
        {
            let mut b = builder.when(per[ps.sigma]);
            note::enforce_chain(&mut b, &arr(l, R), &in_l[DIGEST..]);
        }
        {
            let mut b = builder.when(per[ps.cmi]);
            note::enforce_chain_unless(&mut b, d, &out_l, &in_n[..DIGEST]);
            note::enforce_nonzero_commitment(&mut b, d, &out_l, &arr(l, CM_NONZERO));
            value::enforce_zero_when(&mut b, d, r_l);
        }
        for i in 0..N_IN {
            let mut b = builder.when(per[ps.nf[i]]);
            note::enforce_chain(&mut b, &c_l, &in_l[DIGEST..]);
            public::enforce_digest(&mut b, &out_l, &pv[pvl.nf[i]..pvl.nf[i] + DIGEST]);
            merkle::enforce_path_step(&mut b, n[BIT], &arr(&in_l, 0), &in_n);
        }
        {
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
            value::enforce_accumulate(&mut b, s_l, s_n, per[ps.sigma], r_l);
            register::enforce_keep(&mut b, &l[ASSET..CM_NONZERO], &n[ASSET..CM_NONZERO]);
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
            register::enforce_keep(&mut b, &l[C..ASSET], &n[C..ASSET]);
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
        let public_out = &pv[pvl.public_out..pvl.public_out + SHARE_LIMBS];
        {
            // Carry bits: this row's 16 lanes, then the next row's first 5.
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
                Some(public_out),
                &bits,
                CARRY_BITS,
                Self::CARRY_OFFSET,
            );
            for m in 0..SHARE_LIMBS {
                b.assert_eq(r_l[m], public_out[m]);
            }
        }
        {
            let mut b = builder.when(per[ps.cons2]);
            public::enforce_pub_asset(
                &mut b,
                public_out,
                in_l[Z_LANE],
                in_l[INV_LANE],
                &asset,
                &pv[pvl.pub_asset..pvl.pub_asset + ASSET_LIMBS],
            );
        }
        for (q, &(i, i2)) in lay.pairs.iter().enumerate() {
            let mut b = builder.when(per[ps.neq[q]]);
            public::enforce_distinct(
                &mut b,
                &in_l[..DIGEST],
                &pv[pvl.nf[i]..pvl.nf[i] + DIGEST],
                &pv[pvl.nf[i2]..pvl.nf[i2] + DIGEST],
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::shape;

    #[test]
    fn count_and_degree() {
        let (count, degree) = shape(&TransactAir::<2, 3>::new());
        std::println!("TransactAir<2, 3>: {count} constraints, degree {degree}, width {WIDTH}");
        assert_eq!(degree, 3);
        assert_eq!(count, 486);
    }
}
