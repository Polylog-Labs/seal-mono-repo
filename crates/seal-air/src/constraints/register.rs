//! Register columns carried along rows: `x_next = x` on the transitions a selector picks.

use p3_air::AirBuilder;

/// `x_next[m] = x[m]` for every m (the caller applies the selector). N constraints, degree 1.
pub fn enforce_keep<AB: AirBuilder>(b: &mut AB, x: &[AB::Var], x_next: &[AB::Var]) {
    for (a, n) in x.iter().zip(x_next) {
        b.assert_eq(*n, *a);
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

    test_air!(
        KeepAir,
        3,
        0,
        vec![vec![F::ONE, F::ZERO, F::ZERO, F::ZERO]],
        |b| {
            let main = b.main();
            let (l, n) = (main.current_slice().to_vec(), main.next_slice().to_vec());
            let sel = b.periodic_values()[0];
            let mut f = b.when(sel);
            enforce_keep(&mut f, &l, &n);
        }
    );

    #[test]
    fn keeps_only_where_selected() {
        assert_eq!(shape(&KeepAir), (3, 2)); // degree 1, times the selector
        let v: Vec<F> = [1u32, 2, 3, 1, 2, 3, 7, 8, 9, 0, 0, 0]
            .iter()
            .map(|&x| F::from_u32(x))
            .collect();
        assert!(failures(&KeepAir, &RowMajorMatrix::new(v.clone(), 3), &[]).is_empty());
        let mut bad = v;
        bad[4] += F::ONE;
        assert_eq!(
            failures(&KeepAir, &RowMajorMatrix::new(bad, 3), &[]),
            vec![1]
        );
    }
}
