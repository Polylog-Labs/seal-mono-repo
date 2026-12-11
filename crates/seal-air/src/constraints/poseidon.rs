//! The Poseidon1-16 permutation (`p3-poseidon1-air`), one per row, in columns `0..P1W`.

use p3_air::{Air, AirBuilder};
use p3_koala_bear::{
    KOALABEAR_POSEIDON_HALF_FULL_ROUNDS, KOALABEAR_POSEIDON_PARTIAL_ROUNDS_16,
    KOALABEAR_POSEIDON1_RC_16, MDSKoalaBearData,
};
use p3_monty_31::MDSUtils;
use p3_poseidon1::Poseidon1Constants;
use p3_poseidon1_air::{
    FullRoundConstants as P1FullRoundConstants, PartialRoundConstants as P1PartialRoundConstants,
    Poseidon1Air,
};
use p3_uni_stark::SubAirBuilder;

use crate::F;
pub use crate::trace::poseidon::{HALF_FULL, P1W, PARTIAL};
use crate::trace::poseidon::{SBOX_DEGREE, SBOX_REGISTERS, W};

pub type P1Air = Poseidon1Air<F, W, SBOX_DEGREE, SBOX_REGISTERS, HALF_FULL, PARTIAL>;
pub type FullRoundConstants = P1FullRoundConstants<F, W>;
pub type PartialRoundConstants = P1PartialRoundConstants<F, W>;

/// Constraints per permutation: 16 per full round (8), 1 per partial round (20).
pub const NUM_CONSTRAINTS: usize = 2 * HALF_FULL * W + PARTIAL;

/// The KoalaBear Poseidon1-16 constants of `p3_koala_bear::default_koalabear_poseidon1_16`,
/// in the optimised (sparse partial round) form the AIR uses.
pub fn poseidon1_constants() -> (FullRoundConstants, PartialRoundConstants) {
    let raw = Poseidon1Constants {
        rounds_f: 2 * KOALABEAR_POSEIDON_HALF_FULL_ROUNDS,
        rounds_p: KOALABEAR_POSEIDON_PARTIAL_ROUNDS_16,
        mds_circ_col: MDSKoalaBearData::MATRIX_CIRC_MDS_16_COL,
        round_constants: KOALABEAR_POSEIDON1_RC_16.to_vec(),
    };
    raw.to_optimized()
}

/// The permutation of the row, on every row, in columns `0..P1W`.
///
/// 148 constraints (`NUM_CONSTRAINTS`), degree 3: full rounds `(M·(s + rc)^3)_i − post_i`,
/// partial rounds `s_0^3 − post`.
pub fn enforce<AB: AirBuilder<F = F>>(builder: &mut AB, p1: &P1Air) {
    let mut sub = SubAirBuilder::<AB, P1Air, AB::Var>::new(builder, 0..P1W);
    p1.eval(&mut sub);
}

#[cfg(test)]
mod tests {
    use alloc::vec;
    use alloc::vec::Vec;

    use p3_field::PrimeCharacteristicRing;
    use p3_matrix::dense::RowMajorMatrix;
    use p3_poseidon1_air::generate_trace_rows;

    use super::*;
    use crate::testing::{failures, shape, test_air};
    use crate::trace::poseidon::COL_OUTPUT;

    test_air!(PermAir, P1W, 0, Vec::new(), |b| {
        let (full, partial) = poseidon1_constants();
        enforce(b, &P1Air::new(full, partial));
    });

    fn trace(inputs: Vec<[F; 16]>) -> RowMajorMatrix<F> {
        let (full, partial) = poseidon1_constants();
        generate_trace_rows::<F, 16, 3, 0, HALF_FULL, PARTIAL>(inputs, &full, &partial, 0)
    }

    #[test]
    fn count_and_degree() {
        assert_eq!(shape(&PermAir), (NUM_CONSTRAINTS, 3));
        assert_eq!(NUM_CONSTRAINTS, 148);
    }

    #[test]
    fn honest_rows_pass_and_a_changed_post_fails() {
        let inputs: Vec<[F; 16]> = (0..4)
            .map(|r| core::array::from_fn(|j| F::from_u32((r * 16 + j) as u32)))
            .collect();
        let mut t = trace(inputs);
        assert!(failures(&PermAir, &t, &[]).is_empty());
        t.values[P1W + COL_OUTPUT] += F::ONE;
        assert_eq!(failures(&PermAir, &t, &[]), vec![NUM_CONSTRAINTS - W]);
    }
}
