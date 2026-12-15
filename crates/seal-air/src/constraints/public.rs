//! Binding of trace cells to public values.

use p3_air::AirBuilder;

use p3_field::PrimeCharacteristicRing;

use crate::params::{ASSET_LIMBS, DIGEST, SHARE_LIMBS};

/// `x == pv[0..8]` (the caller applies a row filter). 8 constraints, degree 1.
pub fn enforce_digest<AB: AirBuilder>(b: &mut AB, x: &[AB::Var; DIGEST], pv: &[AB::PublicVar]) {
    for j in 0..DIGEST {
        b.assert_eq(x[j], pv[j]);
    }
}

/// `gate · (x − pv[0..8]) == 0`. 8 constraints, degree 2 (degree of `gate` plus 1).
pub fn enforce_digest_gated<AB: AirBuilder>(
    b: &mut AB,
    gate: AB::Expr,
    x: &[AB::Var; DIGEST],
    pv: &[AB::PublicVar],
) {
    for j in 0..DIGEST {
        b.assert_zero(gate.clone() * (x[j].into() - pv[j].into()));
    }
}

/// `pubAsset = z · asset` with `z = [publicOut ≠ 0]` (docs/SPEC.md §2.2): for
/// `s = Σ publicOut[k]`, `s·(1 − z) = 0`, `z = s·inv`, `pubAsset[m] = z·asset[m]`.
/// 8 constraints, degree 2.
pub fn enforce_pub_asset<AB: AirBuilder>(
    b: &mut AB,
    public_out: &[AB::PublicVar],
    z: AB::Var,
    inv: AB::Var,
    asset: &[AB::Var; ASSET_LIMBS],
    pub_asset: &[AB::PublicVar],
) {
    let mut s = AB::Expr::ZERO;
    for k in 0..SHARE_LIMBS {
        s += public_out[k].into();
    }
    b.assert_zero(s.clone() * (AB::Expr::ONE - z.into()));
    b.assert_eq(z, s * inv.into());
    for m in 0..ASSET_LIMBS {
        b.assert_eq(pub_asset[m], z.into() * asset[m].into());
    }
}

/// Two public digests differ: `Σ_j w_j·(x_j − y_j) = 1` for a witness `w`.
/// 1 constraint, degree 1.
pub fn enforce_distinct<AB: AirBuilder>(
    b: &mut AB,
    w: &[AB::Var],
    x: &[AB::PublicVar],
    y: &[AB::PublicVar],
) {
    let mut acc = AB::Expr::ZERO;
    for j in 0..DIGEST {
        acc += w[j].into() * (x[j].into() - y[j].into());
    }
    b.assert_one(acc);
}

/// `Σ_i alpha_i · pv_i[j]` for lane j: the public digest a row selects with the periodic
/// coefficients `alpha` (ConsolidateAir, docs/SPEC.md §6.5).
fn selected<AB: AirBuilder>(
    alpha: &[AB::PeriodicVar],
    pvs: &[&[AB::PublicVar]],
    j: usize,
) -> AB::Expr {
    let mut acc = AB::Expr::ZERO;
    for (a, pv) in alpha.iter().zip(pvs) {
        acc += (*a).into() * pv[j].into();
    }
    acc
}

/// `x == Σ_i alpha_i · pv_i` lane by lane, where `alpha` is one-hot on the rows the caller
/// selects: one constraint family binds the rows of every input to its own public digest.
/// 8 constraints, degree 1.
pub fn enforce_digest_selected<AB: AirBuilder>(
    b: &mut AB,
    x: &[AB::Var; DIGEST],
    alpha: &[AB::PeriodicVar],
    pvs: &[&[AB::PublicVar]],
) {
    for j in 0..DIGEST {
        b.assert_eq(x[j], selected::<AB>(alpha, pvs, j));
    }
}

/// Two public digests differ, the pair chosen by `alpha` (+1 for one, −1 for the other):
/// `Σ_j w_j · (Σ_i alpha_i · pv_i[j]) = 1` for a witness `w`. 1 constraint, degree 2.
pub fn enforce_distinct_selected<AB: AirBuilder>(
    b: &mut AB,
    w: &[AB::Var],
    alpha: &[AB::PeriodicVar],
    pvs: &[&[AB::PublicVar]],
) {
    let mut acc = AB::Expr::ZERO;
    for j in 0..DIGEST {
        acc += w[j].into() * selected::<AB>(alpha, pvs, j);
    }
    b.assert_one(acc);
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
        DigestAir,
        DIGEST,
        2 * DIGEST,
        vec![vec![F::ZERO, F::ONE]],
        |b| {
            let main = b.main();
            let l: [AB::Var; DIGEST] = core::array::from_fn(|j| main.current_slice()[j]);
            let pv = b.public_values().to_vec();
            let sel = b.periodic_values()[0];
            {
                let mut f = b.when_first_row();
                enforce_digest(&mut f, &l, &pv[..DIGEST]);
            }
            enforce_digest_gated(b, sel.into(), &l, &pv[DIGEST..]);
        }
    );

    #[test]
    fn count_and_degree() {
        assert_eq!(shape(&DigestAir), (2 * DIGEST, 2));
        assert_eq!(shape(&PubAssetAir), (8 + 1, 2));
    }

    // Columns: z, inv, asset[6], w[16]. Public: publicOut[8], pubAsset[6], x[16], y[16].
    test_air!(PubAssetAir, 8 + DIGEST, 14 + 2 * DIGEST, Vec::new(), |b| {
        let main = b.main();
        let l = main.current_slice().to_vec();
        let pv = b.public_values().to_vec();
        let asset: [AB::Var; ASSET_LIMBS] = core::array::from_fn(|m| l[2 + m]);
        enforce_pub_asset(b, &pv[..8], l[0], l[1], &asset, &pv[8..14]);
        enforce_distinct(b, &l[8..], &pv[14..14 + DIGEST], &pv[14 + DIGEST..]);
    });

    #[test]
    fn pub_asset_is_the_asset_iff_value_leaves() {
        use p3_field::Field;
        let asset: Vec<F> = (0..6).map(|m| F::from_u32(1000 + m)).collect();
        let x: Vec<F> = (0..DIGEST).map(F::from_usize).collect();
        let mut y = x.clone();
        y[2] += F::ONE;
        let check = |out: u32, pub_asset: &[F], z: F, inv: F| {
            let mut row = vec![z, inv];
            row.extend_from_slice(&asset);
            row.extend((0..DIGEST as u32).map(|j| if j == 2 { -F::ONE } else { F::ZERO }));
            let mut pv = vec![F::ZERO; 8];
            pv[1] = F::from_u32(out);
            pv.extend_from_slice(pub_asset);
            pv.extend_from_slice(&x);
            pv.extend_from_slice(&y);
            failures(&PubAssetAir, &RowMajorMatrix::new(row, 8 + DIGEST), &pv)
        };
        let zero = vec![F::ZERO; 6];
        assert!(check(0, &zero, F::ZERO, F::ZERO).is_empty());
        assert!(check(7, &asset, F::ONE, F::from_u32(7).inverse()).is_empty());
        // publicOut = 0 with the asset exposed: z must be 0, so pubAsset must be 0.
        assert!(!check(0, &asset, F::ONE, F::ZERO).is_empty());
        assert!(!check(0, &asset, F::ZERO, F::ZERO).is_empty());
        // publicOut > 0 with a hidden or wrong asset.
        assert!(!check(7, &zero, F::ZERO, F::ZERO).is_empty());
        let mut wrong = asset.clone();
        wrong[5] += F::ONE;
        assert!(!check(7, &wrong, F::ONE, F::from_u32(7).inverse()).is_empty());
    }

    #[test]
    fn binds_on_the_selected_rows_only() {
        let a: Vec<F> = (0..DIGEST as u32).map(|j| F::from_u32(j + 1)).collect();
        let c: Vec<F> = (0..DIGEST as u32).map(|j| F::from_u32(j + 50)).collect();
        let t = RowMajorMatrix::new([a.clone(), c.clone()].concat(), DIGEST);
        let pv = [a, c].concat();
        assert!(failures(&DigestAir, &t, &pv).is_empty());
        let mut bad = pv.clone();
        bad[3] += F::ONE;
        assert_eq!(failures(&DigestAir, &t, &bad), vec![3]);
        let mut bad = pv;
        bad[2 * DIGEST - 1] += F::ONE;
        assert_eq!(failures(&DigestAir, &t, &bad), vec![2 * DIGEST - 1]);
    }

    // Columns: x[16]. Public: three digests. Periodic: alpha[3] and the NEQ selector, over
    // rows (NF of input 1, NEQ of the pair (0, 2)).
    test_air!(
        SelectedAir,
        DIGEST,
        3 * DIGEST,
        vec![
            vec![F::ZERO, F::ONE],
            vec![F::ONE, F::ZERO],
            vec![F::ZERO, F::NEG_ONE],
            vec![F::ONE, F::ZERO],
            vec![F::ZERO, F::ONE],
        ],
        |b| {
            let main = b.main();
            let l: [AB::Var; DIGEST] = core::array::from_fn(|j| main.current_slice()[j]);
            let pv = b.public_values().to_vec();
            let per = b.periodic_values().to_vec();
            let pvs: Vec<&[AB::PublicVar]> =
                (0..3).map(|i| &pv[DIGEST * i..DIGEST * (i + 1)]).collect();
            {
                let mut f = b.when(per[3]);
                enforce_digest_selected(&mut f, &l, &per[..3], &pvs);
            }
            let mut f = b.when(per[4]);
            enforce_distinct_selected(&mut f, &l, &per[..3], &pvs);
        }
    );

    #[test]
    fn selected_digests_and_pairs() {
        use p3_field::Field;
        assert_eq!(shape(&SelectedAir), (DIGEST + 1, 3));
        let d: Vec<Vec<F>> = (0..3)
            .map(|i| {
                (0..DIGEST as u32)
                    .map(|j| F::from_u32(100 * i + j))
                    .collect()
            })
            .collect();
        let mut pv = [d[0].clone(), d[1].clone(), d[2].clone()].concat();
        // Row 0 is input 1's NF row; row 1 holds w for nf0 − nf2 (they differ in every lane).
        let mut w = vec![F::ZERO; DIGEST];
        w[3] = (d[0][3] - d[2][3]).inverse();
        let t = RowMajorMatrix::new([d[1].clone(), w].concat(), DIGEST);
        assert!(failures(&SelectedAir, &t, &pv).is_empty());
        // Another input's nullifier on row 0.
        pv[DIGEST + 2] += F::ONE;
        assert_eq!(failures(&SelectedAir, &t, &pv), vec![2]);
        // Equal digests: no witness w exists.
        let mut pv = [d[0].clone(), d[1].clone(), d[0].clone()].concat();
        assert_eq!(failures(&SelectedAir, &t, &pv), vec![DIGEST]);
        pv[2 * DIGEST] += F::ONE; // differ in lane 0 only, w still on lane 3
        assert_eq!(failures(&SelectedAir, &t, &pv), vec![DIGEST]);
    }
}
