//! Merkle path: direction bits, chaining of the path rows, and the index accumulators that tie
//! the path bits to the leaf index hashed into a nullifier.

use p3_air::AirBuilder;

use crate::params::DIGEST;

/// The path direction bit is boolean. 1 constraint, degree 2.
pub fn enforce_bit<AB: AirBuilder>(b: &mut AB, bit: AB::Var) {
    b.assert_bool(bit);
}

/// Path chaining into the next row, selected by the periodic `sel`: the next row's input is
/// `(cur, sib)` if `bit_next = 0` and `(sib, cur)` if `bit_next = 1`.
/// 8 constraints `sel · (left + bit · (right − left))`, degree 3.
pub fn enforce_path_link<AB: AirBuilder>(
    b: &mut AB,
    sel: AB::PeriodicVar,
    bit_next: AB::Var,
    cur: &[AB::Var; DIGEST],
    in_next: &[AB::Var; 2 * DIGEST],
) {
    for j in 0..DIGEST {
        // bit = 0: cur is the left half; bit = 1: cur is the right half.
        let left = in_next[j].into() - cur[j].into();
        let right = in_next[DIGEST + j].into() - cur[j].into();
        let pick = left.clone() + bit_next.into() * (right - left);
        b.assert_zero(sel.into() * pick);
    }
}

/// Path chaining for a caller-filtered row: the next row's input is `(cur, sib)` if
/// `bit_next = 0` and `(sib, cur)` if `bit_next = 1`. 8 constraints, degree 2.
pub fn enforce_path_step<AB: AirBuilder>(
    b: &mut AB,
    bit_next: AB::Var,
    cur: &[AB::Var; DIGEST],
    in_next: &[AB::Var; 2 * DIGEST],
) {
    for j in 0..DIGEST {
        let left = in_next[j].into() - cur[j].into();
        let right = in_next[DIGEST + j].into() - cur[j].into();
        b.assert_zero(left.clone() + bit_next.into() * (right - left));
    }
}

/// Accumulator step that may also reset: `keep · (acc_next − acc) + weight · bit_next = 0`.
/// Where `keep = 1` this is the step `acc_next = acc − weight · bit_next`; where `keep = weight = 0` (between input
/// segments) the accumulator is free. `weight` must vanish wherever `keep` does.
/// 1 constraint, degree 2.
pub fn enforce_index_carry<AB: AirBuilder>(
    b: &mut AB,
    keep: AB::PeriodicVar,
    acc: AB::Var,
    acc_next: AB::Var,
    weight: AB::PeriodicVar,
    bit_next: AB::Var,
) {
    b.assert_zero(keep.into() * (acc_next.into() - acc.into()) + weight.into() * bit_next.into());
}

/// Every index bit was consumed: both accumulators are zero. 2 constraints, degree 1.
pub fn enforce_index_consumed<AB: AirBuilder>(b: &mut AB, lo: AB::Var, hi: AB::Var) {
    b.assert_zero(lo);
    b.assert_zero(hi);
}

/// `weight_l(level)`: the periodic weights of the two accumulators for a path level.
pub fn level_weights(level: usize) -> (u32, u32) {
    if level < 16 {
        (1 << level, 0)
    } else {
        (0, 1 << (level - 16))
    }
}

#[cfg(test)]
mod tests {
    use alloc::vec;
    use alloc::vec::Vec;

    use p3_air::WindowAccess;
    use p3_field::PrimeCharacteristicRing;
    use p3_matrix::dense::RowMajorMatrix;

    use super::*;
    use crate::F;
    use crate::testing::{failures, shape, test_air};

    // Columns: in[32], cur[16], bit, acc. Periodic: [sel, weight].
    const BIT: usize = 3 * DIGEST;
    const ACC: usize = BIT + 1;
    const W: usize = ACC + 1;
    fn per() -> Vec<Vec<F>> {
        vec![vec![F::ONE, F::ZERO], vec![F::from_u32(4), F::ZERO]]
    }
    test_air!(LinkAir, W, 0, per(), |b| {
        let main = b.main();
        let (l, n) = (main.current_slice().to_vec(), main.next_slice().to_vec());
        let per = b.periodic_values().to_vec();
        enforce_bit(b, l[BIT]);
        let cur: [AB::Var; DIGEST] = core::array::from_fn(|j| l[2 * DIGEST + j]);
        let inn: [AB::Var; 2 * DIGEST] = core::array::from_fn(|j| n[j]);
        {
            let mut t = b.when_transition();
            enforce_path_link(&mut t, per[0], n[BIT], &cur, &inn);
        }
        let mut last = b.when_last_row();
        enforce_index_consumed(&mut last, l[ACC], l[ACC]);
    });

    test_air!(StepAir, W, 0, per(), |b| {
        let main = b.main();
        let (l, n) = (main.current_slice().to_vec(), main.next_slice().to_vec());
        let per = b.periodic_values().to_vec();
        let cur: [AB::Var; DIGEST] = core::array::from_fn(|j| l[2 * DIGEST + j]);
        let inn: [AB::Var; 2 * DIGEST] = core::array::from_fn(|j| n[j]);
        enforce_index_carry(b, per[0], l[ACC], n[ACC], per[1], n[BIT]);
        let mut f = b.when(per[0]);
        enforce_path_step(&mut f, n[BIT], &cur, &inn);
    });

    #[test]
    fn step_and_carry_count_degree_and_behaviour() {
        assert_eq!(shape(&StepAir), (1 + DIGEST, 3));
        for bit in [0, 1] {
            assert!(failures(&StepAir, &trace(bit), &[]).is_empty(), "bit {bit}");
        }
        let mut t = trace(1);
        t.values[W + DIGEST] += F::ONE; // cur's lane 0 sits in the right half when bit = 1
        assert_eq!(failures(&StepAir, &t, &[]), vec![1]);
    }

    fn trace(bit: u32) -> RowMajorMatrix<F> {
        let cur: Vec<F> = (0..DIGEST).map(|j| F::from_u32(100 + j as u32)).collect();
        let sib: Vec<F> = (0..DIGEST).map(|j| F::from_u32(200 + j as u32)).collect();
        let mut r0 = vec![F::ZERO; W];
        r0[2 * DIGEST..BIT].copy_from_slice(&cur);
        r0[ACC] = F::from_u32(4 * bit);
        let mut r1 = vec![F::ZERO; W];
        let (a, c) = if bit == 0 { (&cur, &sib) } else { (&sib, &cur) };
        r1[..DIGEST].copy_from_slice(a);
        r1[DIGEST..2 * DIGEST].copy_from_slice(c);
        r1[BIT] = F::from_u32(bit);
        RowMajorMatrix::new([r0, r1].concat(), W)
    }

    #[test]
    fn count_and_degree() {
        assert_eq!(shape(&LinkAir), (1 + DIGEST + 2, 3));
    }

    #[test]
    fn both_directions_pass_and_tampering_fails() {
        for bit in [0, 1] {
            assert!(failures(&LinkAir, &trace(bit), &[]).is_empty(), "bit {bit}");
        }
        // A flipped bit breaks the link.
        let mut t = trace(1);
        t.values[W + BIT] = F::ZERO;
        let f = failures(&LinkAir, &t, &[]);
        assert!(f.contains(&1) && f.contains(&2), "{f:?}");
        // A non-boolean bit.
        let mut t = trace(0);
        t.values[BIT] = F::TWO;
        assert_eq!(failures(&LinkAir, &t, &[]), vec![0]);
        // A wrong sibling position.
        let mut t = trace(0);
        t.values[W] += F::ONE;
        assert_eq!(failures(&LinkAir, &t, &[]), vec![1]);
    }
}
