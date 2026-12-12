//! The Poseidon1-16 column block (`p3-poseidon1-air`): one permutation per row, in columns
//! `0..P1W` of every seal trace.

use core::borrow::Borrow;

use p3_poseidon1_air::{Poseidon1Cols, num_cols};

use crate::params::DIGEST;

/// Permutation width.
pub const W: usize = 16;
/// Full rounds at each end.
pub const HALF_FULL: usize = 4;
/// Partial rounds.
pub const PARTIAL: usize = 20;
/// S-box degree (x^3).
pub const SBOX_DEGREE: u64 = 3;
/// S-box registers: none (the cube is inlined, so the full-round constraints have degree 3).
pub const SBOX_REGISTERS: usize = 0;

pub type Cols<T> = Poseidon1Cols<T, W, SBOX_DEGREE, SBOX_REGISTERS, HALF_FULL, PARTIAL>;

/// Columns of one Poseidon1-16 permutation.
pub const P1W: usize = num_cols::<W, SBOX_DEGREE, SBOX_REGISTERS, HALF_FULL, PARTIAL>();

/// Offsets inside the block: inputs, then the initial full rounds, the partial rounds and the
/// terminal full rounds (each full round stores its 16 post-S-box-and-MDS values).
pub const COL_INPUTS: usize = 0;
pub const COL_BEGIN: usize = COL_INPUTS + W;
pub const COL_PARTIAL: usize = COL_BEGIN + HALF_FULL * W;
pub const COL_END: usize = COL_PARTIAL + PARTIAL;
/// First column of the permutation output (the last full round's post state).
pub const COL_OUTPUT: usize = COL_END + (HALF_FULL - 1) * W;

/// Output (first 8 lanes of the final state) of the permutation in a row.
pub fn output<T: Copy>(row: &[T]) -> [T; DIGEST] {
    let cols: &Cols<T> = row[..P1W].borrow();
    core::array::from_fn(|j| cols.ending_full_rounds[HALF_FULL - 1].post[j])
}

/// The 16 input lanes of the permutation in a row.
pub fn input<T: Copy>(row: &[T]) -> [T; W] {
    let cols: &Cols<T> = row[..P1W].borrow();
    cols.inputs
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn named_offsets_match_the_column_struct() {
        let row: alloc::vec::Vec<usize> = (0..P1W).collect();
        assert_eq!(input(&row), core::array::from_fn(|j| COL_INPUTS + j));
        assert_eq!(output(&row), core::array::from_fn(|j| COL_OUTPUT + j));
        assert_eq!(COL_END + HALF_FULL * W, P1W);
        assert_eq!(P1W, 164);
    }
}
