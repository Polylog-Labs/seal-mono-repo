//! Note hashing: the shape of the permutation inputs that commit to a note or derive its
//! nullifier, and their links to neighbouring rows.

use p3_air::AirBuilder;
use p3_field::PrimeCharacteristicRing;

use crate::params::{
    ASSET_LIMBS, DIGEST, SCOPE_LEN, SK_LEN, TAG_NF, TAG_NF_DUMMY, TAG_NF_PEND, TAG_NOTE, TAG_PEND,
    TAG_PK, TAG_PRE,
};

/// First scope lane of an `NK` row's input: after the tag, `sk` and the two index lanes.
pub const NK_SCOPE_LANE: usize = 3 + SK_LEN;
/// First scope lane of an `NKP` row's input: after the tag and `pre`.
pub const NKP_SCOPE_LANE: usize = 1 + DIGEST;
/// First index lane of an `NKP` row's input: after the scope (`idx_lo`, then `idx_hi`).
pub const NKP_INDEX_LANE: usize = NKP_SCOPE_LANE + SCOPE_LEN;

/// `NK` row: input `tag(d) ‖ sk ‖ lo ‖ hi ‖ scope` with
/// `tag = TAG_NF + d·(TAG_NF_DUMMY − TAG_NF)` and `index = (lo, hi)` the accumulators; the
/// register `c` is the output unless the input is pending (`(1 − k)·(c − out) = 0`); `d` and
/// `k` boolean and `d·k = 0` (docs/SPEC.md §1.6, §1.7).
/// 19 constraints: 8 of degree 1, 11 of degree 2.
pub fn enforce_nk_row<AB: AirBuilder, S: Into<AB::Expr> + Copy>(
    b: &mut AB,
    input: &[AB::Var; 16],
    out: &[AB::Var; DIGEST],
    (d, k): (AB::Var, AB::Var),
    index: (AB::Var, AB::Var),
    c: &[AB::Var; DIGEST],
    scope: &[S],
) {
    let (lo, hi) = index;
    let dd = AB::Expr::from_u32(TAG_NF_DUMMY) - AB::Expr::from_u32(TAG_NF);
    b.assert_eq(input[0], AB::Expr::from_u32(TAG_NF) + d.into() * dd);
    b.assert_eq(input[1 + SK_LEN], lo);
    b.assert_eq(input[2 + SK_LEN], hi);
    for j in 0..SCOPE_LEN {
        b.assert_eq(input[NK_SCOPE_LANE + j], scope[j]);
    }
    for j in 0..DIGEST {
        b.assert_zero((AB::Expr::ONE - k.into()) * (c[j].into() - out[j].into()));
    }
    b.assert_bool(d);
    b.assert_bool(k);
    b.assert_zero(d.into() * k.into());
}

/// `PK` → `PAIR`: the spender's `pk` is the pair's recipient half unless this is a refund of a
/// pending note, and its refund half when it is (`refund` is the public bit):
/// `(1 − k·refund)·(pair[j] − pk[j]) = 0`, `k·refund·(pair[8 + j] − pk[j]) = 0`.
/// An ordinary note (`k = 0`) so forwards `pk` in the recipient half. 16 constraints, degree 2.
pub fn enforce_owner_link<AB: AirBuilder, P: Into<AB::Expr> + Copy>(
    b: &mut AB,
    pk: &[AB::Var; DIGEST],
    pair: &[AB::Var; 16],
    k: AB::Var,
    refund: P,
) {
    let kr = k.into() * refund.into();
    for j in 0..DIGEST {
        b.assert_zero((AB::Expr::ONE - kr.clone()) * (pair[j].into() - pk[j].into()));
        b.assert_zero(kr.clone() * (pair[DIGEST + j].into() - pk[j].into()));
    }
}

/// `PAIR` → `PRE`: the owner lanes of the precommitment are the pair's digest for a pending
/// note and the forwarded `pk` otherwise: `lanes[j] = pair[j] + k·(out[j] − pair[j])`.
/// 8 constraints, degree 2.
pub fn enforce_owner_select<AB: AirBuilder>(
    b: &mut AB,
    pair: &[AB::Var; 16],
    out: &[AB::Var; DIGEST],
    k: AB::Var,
    lanes: &[AB::Var],
) {
    for j in 0..DIGEST {
        b.assert_eq(
            lanes[j],
            pair[j].into() + k.into() * (out[j].into() - pair[j].into()),
        );
    }
}

/// `PRE` row of TransactAir: tag `TAG_PRE + k·(TAG_PEND − TAG_PRE)`, so the note's kind is
/// bound by its precommitment. 1 constraint, degree 2.
pub fn enforce_pre_row_kind<AB: AirBuilder>(b: &mut AB, input: &[AB::Var; 16], k: AB::Var) {
    let dk = AB::Expr::from_u32(TAG_PEND) - AB::Expr::from_u32(TAG_PRE);
    b.assert_eq(input[0], AB::Expr::from_u32(TAG_PRE) + k.into() * dk);
}

/// `NKP` row: input `TAG_NF_PEND ‖ pre ‖ scope ‖ lo ‖ hi` with `index = (lo, hi)` the
/// accumulators, which still hold the leaf index the `NK` row hashed (docs/SPEC.md §1.7,
/// OPEN_QUESTIONS.md Q10); the register `c` is the output when the input is pending
/// (`k·(c − out) = 0`). The `pre` lanes are chained in from the `PRE` row and on to the `CM1`
/// row. 16 constraints: 8 of degree 1, 8 of degree 2.
pub fn enforce_nkp_row<AB: AirBuilder, S: Into<AB::Expr> + Copy>(
    b: &mut AB,
    input: &[AB::Var; 16],
    out: &[AB::Var; DIGEST],
    k: AB::Var,
    index: (AB::Var, AB::Var),
    c: &[AB::Var; DIGEST],
    scope: &[S],
) {
    let (lo, hi) = index;
    b.assert_eq(input[0], AB::Expr::from_u32(TAG_NF_PEND));
    for j in 0..SCOPE_LEN {
        b.assert_eq(input[NKP_SCOPE_LANE + j], scope[j]);
    }
    b.assert_eq(input[NKP_INDEX_LANE], lo);
    b.assert_eq(input[NKP_INDEX_LANE + 1], hi);
    for j in 0..DIGEST {
        b.assert_zero(k.into() * (c[j].into() - out[j].into()));
    }
}

/// The next row (`PK`) hashes the same `sk` as this `NK` row. 8 constraints, degree 1.
pub fn enforce_same_sk<AB: AirBuilder>(
    b: &mut AB,
    nk_input: &[AB::Var; 16],
    pk_input: &[AB::Var; 16],
) {
    for j in 1..1 + SK_LEN {
        b.assert_eq(pk_input[j], nk_input[j]);
    }
}

/// `PK` row: input `TAG_PK ‖ sk ‖ 0^7`. 8 constraints, degree 1.
pub fn enforce_pk_row<AB: AirBuilder>(b: &mut AB, input: &[AB::Var; 16]) {
    b.assert_eq(input[0], AB::Expr::from_u32(TAG_PK));
    for j in 1 + SK_LEN..16 {
        b.assert_zero(input[j]);
    }
}

/// `PRE` row: input `TAG_PRE ‖ pk ‖ blind`, so only the holder of `sk` opens the note.
/// 1 constraint, degree 1 (the `pk` lanes are chained from the `PK` row).
pub fn enforce_pre_row<AB: AirBuilder>(b: &mut AB, input: &[AB::Var; 16]) {
    b.assert_eq(input[0], AB::Expr::from_u32(TAG_PRE));
}

/// Chaining: `lanes[j] = out[j]`, the previous block's digest feeding the next block.
/// 8 constraints, degree 1.
pub fn enforce_chain<AB: AirBuilder>(b: &mut AB, out: &[AB::Var; DIGEST], lanes: &[AB::Var]) {
    for j in 0..DIGEST {
        b.assert_eq(lanes[j], out[j]);
    }
}

/// Chaining unless the input is a dummy: `(1 − d)·(lanes_j − out_j) = 0`. 8 constraints, degree 2.
pub fn enforce_chain_unless<AB: AirBuilder>(
    b: &mut AB,
    d: AB::Var,
    out: &[AB::Var; DIGEST],
    lanes: &[AB::Var],
) {
    for j in 0..DIGEST {
        b.assert_zero((AB::Expr::ONE - d.into()) * (lanes[j].into() - out[j].into()));
    }
}

/// The commitment entering the path of every enabled input differs from the empty leaf.
pub fn enforce_nonzero_commitment<AB: AirBuilder>(
    b: &mut AB,
    dummy: AB::Var,
    commitment: &[AB::Var; DIGEST],
    weights: &[AB::Var; DIGEST],
) {
    let mut dot = AB::Expr::ZERO;
    for (limb, weight) in commitment.iter().zip(weights) {
        dot += (*limb).into() * (*weight).into();
    }
    b.assert_one(dot + dummy.into());
}

/// `CM1` row: input `TAG_NOTE ‖ pre ‖ asset ‖ 0`. 8 constraints, degree 1.
pub fn enforce_cm1_row<AB: AirBuilder>(
    b: &mut AB,
    input: &[AB::Var; 16],
    asset: &[AB::Var; ASSET_LIMBS],
) {
    b.assert_eq(input[0], AB::Expr::from_u32(TAG_NOTE));
    for m in 0..ASSET_LIMBS {
        b.assert_eq(input[1 + DIGEST + m], asset[m]);
    }
    b.assert_zero(input[15]);
}

/// `NK` row with the key in a register (ConsolidateAir, docs/SPEC.md §6.5): input
/// `tag(d) ‖ sk ‖ lo ‖ hi ‖ scope` with `tag = TAG_NF + d·(TAG_NF_DUMMY − TAG_NF)`, the key
/// lanes equal to the register `sk` and `index = (lo, hi)` the accumulators; `d` boolean. The
/// output is left to the caller. 17 constraints: 16 of degree 1, 1 of degree 2.
pub fn enforce_nk_row_key<AB: AirBuilder, S: Into<AB::Expr> + Copy>(
    b: &mut AB,
    input: &[AB::Var; 16],
    d: AB::Var,
    index: (AB::Var, AB::Var),
    sk: &[AB::Var; SK_LEN],
    scope: &[S],
) {
    let (lo, hi) = index;
    let dd = AB::Expr::from_u32(TAG_NF_DUMMY) - AB::Expr::from_u32(TAG_NF);
    b.assert_eq(input[0], AB::Expr::from_u32(TAG_NF) + d.into() * dd);
    for j in 0..SK_LEN {
        b.assert_eq(input[1 + j], sk[j]);
    }
    b.assert_eq(input[1 + SK_LEN], lo);
    b.assert_eq(input[2 + SK_LEN], hi);
    for j in 0..SCOPE_LEN {
        b.assert_eq(input[NK_SCOPE_LANE + j], scope[j]);
    }
    b.assert_bool(d);
}

#[cfg(test)]
mod tests {
    use alloc::vec;
    use alloc::vec::Vec;

    use p3_air::{Air, DebugConstraintBuilder, WindowAccess};
    use p3_field::PrimeCharacteristicRing;
    use p3_matrix::dense::RowMajorMatrix;

    use super::*;
    use crate::F;
    use crate::params::TAGS;
    use crate::testing::{failures, shape, test_air};

    // Unfiltered: columns in[16], out[8], reg[8], k, d, lo, hi, asset[6]; one public.
    const PW: usize = 16 + 8 + 8 + 4 + 6;
    fn cols<T: Copy, const N: usize>(r: &[T], off: usize) -> [T; N] {
        core::array::from_fn(|j| r[off + j])
    }
    test_air!(RowsAir, PW, 0, Vec::new(), |b| {
        let main = b.main();
        let (l, n) = (main.current_slice().to_vec(), main.next_slice().to_vec());
        let mut f = b.when_first_row();
        let scope: [_; SCOPE_LEN] = cols(&l, 36);
        enforce_nk_row(
            &mut f,
            &cols(&l, 0),
            &cols(&l, 16),
            (l[33], l[32]),
            (l[34], l[35]),
            &cols(&l, 24),
            &scope,
        );
        enforce_same_sk(&mut f, &cols(&l, 0), &cols(&n, 0));
        enforce_pk_row(&mut f, &cols(&n, 0));
        enforce_pre_row(&mut f, &cols(&l, 0));
    });
    test_air!(ChainAir, PW, 0, Vec::new(), |b| {
        let main = b.main();
        let (l, n) = (main.current_slice().to_vec(), main.next_slice().to_vec());
        enforce_chain(b, &cols(&l, 16), &n[..8]);
        enforce_chain_unless(b, l[33], &cols(&l, 16), &n[8..16]);
        enforce_cm1_row(b, &cols(&l, 0), &cols(&l, 36));
    });

    #[test]
    fn counts_and_degrees() {
        assert_eq!(shape(&RowsAir), (19 + 8 + 8 + 1, 3)); // times is_first_row
        assert_eq!(shape(&ChainAir), (8 + 8 + 8, 2));
    }

    fn nk_rows(tag: u32, d: u32) -> RowMajorMatrix<F> {
        let mut r0 = vec![F::ZERO; PW];
        r0[0] = F::from_u32(tag);
        r0[1..9].fill(F::from_u32(77)); // sk
        r0[33] = F::from_u32(d);
        let mut r1 = vec![F::ZERO; PW];
        r1[0] = F::from_u32(TAG_PK);
        r1[1..9].fill(F::from_u32(77));
        RowMajorMatrix::new([r0, r1].concat(), PW)
    }

    #[test]
    fn nk_tag_follows_the_dummy_bit() {
        // (The PRE tag check fails on these rows by design: they are NK rows.)
        let pre_fail = 35usize;
        for (d, tag, other) in [(0u32, TAG_NF, TAG_NF_DUMMY), (1, TAG_NF_DUMMY, TAG_NF)] {
            assert_eq!(failures(&RowsAir, &nk_rows(tag, d), &[]), vec![pre_fail]);
            // A dummy cannot take a note's tag (and so its nullifier), nor the reverse.
            assert_eq!(
                failures(&RowsAir, &nk_rows(other, d), &[]),
                vec![0, pre_fail]
            );
        }
        let mut t = nk_rows(TAG_NF, 0);
        t.values[PW + 3] += F::ONE; // another sk in the PK row
        assert_eq!(failures(&RowsAir, &t, &[]), vec![19 + 2, pre_fail]);
        let mut t = nk_rows(TAG_NF, 2);
        t.values[0] =
            F::from_u32(TAG_NF) + F::TWO * (F::from_u32(TAG_NF_DUMMY) - F::from_u32(TAG_NF));
        assert_eq!(failures(&RowsAir, &t, &[]), vec![16, pre_fail]);
        // A dummy cannot be pending (it would take a pending note's key).
        let mut t = nk_rows(TAG_NF_DUMMY, 1);
        t.values[32] = F::ONE;
        assert_eq!(failures(&RowsAir, &t, &[]), vec![18, pre_fail]);
    }

    // Columns: in[16], d, lo, hi, sk[8], scope[5].
    const KW: usize = 16 + 3 + 8 + SCOPE_LEN;
    test_air!(KeyNkAir, KW, 0, Vec::new(), |b| {
        let main = b.main();
        let l = main.current_slice().to_vec();
        let mut f = b.when_first_row();
        let scope: [_; SCOPE_LEN] = cols(&l, 27);
        enforce_nk_row_key(
            &mut f,
            &cols(&l, 0),
            l[16],
            (l[17], l[18]),
            &cols(&l, 19),
            &scope,
        );
    });

    fn key_nk_row(tag: u32, d: u32) -> RowMajorMatrix<F> {
        let mut r = vec![F::ZERO; KW];
        r[0] = F::from_u32(tag);
        r[1..9].fill(F::from_u32(77));
        r[9] = F::from_u32(5);
        r[17] = F::from_u32(5);
        r[16] = F::from_u32(d);
        r[19..27].fill(F::from_u32(77));
        RowMajorMatrix::new([r.clone(), r].concat(), KW)
    }

    #[test]
    fn nk_row_with_key_register() {
        assert_eq!(shape(&KeyNkAir), (17, 3)); // times is_first_row
        for (d, tag, other) in [(0u32, TAG_NF, TAG_NF_DUMMY), (1, TAG_NF_DUMMY, TAG_NF)] {
            assert!(failures(&KeyNkAir, &key_nk_row(tag, d), &[]).is_empty());
            assert_eq!(failures(&KeyNkAir, &key_nk_row(other, d), &[]), vec![0]);
        }
        let mut t = key_nk_row(TAG_NF, 0);
        t.values[20] += F::ONE; // another key than the register
        assert_eq!(failures(&KeyNkAir, &t, &[]), vec![2]);
        let mut t = key_nk_row(TAG_NF, 0);
        t.values[9] += F::ONE; // index lane differs from the accumulator
        assert_eq!(failures(&KeyNkAir, &t, &[]), vec![9]);
    }
    // Lane 0 of each tagged row (docs/SPEC.md §1.1). Columns: in[16], out[8], c[8], d, k, lo,
    // hi, sk[8], asset[6], scope[5]; every other cell zero.
    const TW: usize = 16 + 8 + 8 + 4 + 8 + 6 + SCOPE_LEN;
    const D: usize = 32;
    const K: usize = 33;
    test_air!(PkRowAir, TW, 0, Vec::new(), |b| {
        let l = b.main().current_slice().to_vec();
        enforce_pk_row(b, &cols(&l, 0));
    });
    test_air!(PreRowAir, TW, 0, Vec::new(), |b| {
        let l = b.main().current_slice().to_vec();
        enforce_pre_row(b, &cols(&l, 0));
    });
    test_air!(PreKindRowAir, TW, 0, Vec::new(), |b| {
        let l = b.main().current_slice().to_vec();
        enforce_pre_row_kind(b, &cols(&l, 0), l[K]);
    });
    test_air!(Cm1RowAir, TW, 0, Vec::new(), |b| {
        let l = b.main().current_slice().to_vec();
        enforce_cm1_row(b, &cols(&l, 0), &cols(&l, 44));
    });
    test_air!(NkRowAir, TW, 0, Vec::new(), |b| {
        let l = b.main().current_slice().to_vec();
        let scope: [_; SCOPE_LEN] = cols(&l, 50);
        enforce_nk_row(
            b,
            &cols(&l, 0),
            &cols(&l, 16),
            (l[D], l[K]),
            (l[34], l[35]),
            &cols(&l, 24),
            &scope,
        );
    });
    test_air!(NkKeyRowAir, TW, 0, Vec::new(), |b| {
        let l = b.main().current_slice().to_vec();
        let scope: [_; SCOPE_LEN] = cols(&l, 50);
        enforce_nk_row_key(b, &cols(&l, 0), l[D], (l[34], l[35]), &cols(&l, 36), &scope);
    });
    test_air!(NkpRowAir, TW, 0, Vec::new(), |b| {
        let l = b.main().current_slice().to_vec();
        let scope: [_; SCOPE_LEN] = cols(&l, 50);
        enforce_nkp_row(
            b,
            &cols(&l, 0),
            &cols(&l, 16),
            l[K],
            (l[34], l[35]),
            &cols(&l, 24),
            &scope,
        );
    });

    /// Two equal rows: `lanes` written from lane 0, the bits `d` and `k`, every other cell zero.
    fn tag_rows(lanes: &[u32], d: u32, k: u32) -> RowMajorMatrix<F> {
        let mut r = vec![F::ZERO; TW];
        for (j, &x) in lanes.iter().enumerate() {
            r[j] = F::from_u32(x);
        }
        r[D] = F::from_u32(d);
        r[K] = F::from_u32(k);
        RowMajorMatrix::new([r.clone(), r].concat(), TW)
    }

    /// The names of the tags a row accepts in lane 0.
    fn accepted<A>(air: &A, d: u32, k: u32) -> Vec<&'static str>
    where
        A: for<'a> Air<DebugConstraintBuilder<'a, F>>,
    {
        TAGS.iter()
            .filter(|t| failures(air, &tag_rows(&[t.value], d, k), &[]).is_empty())
            .map(|t| t.name)
            .collect()
    }

    /// Each tagged row accepts exactly its own tag, and only in lane 0: with lane 0 empty and
    /// the tag in lane 1, the row fails. Together with `TAGS` pairwise distinct
    /// (`seal_core::domains`), no row can take another hash's domain.
    #[test]
    fn each_row_accepts_exactly_its_tag_in_lane_0() {
        fn check<A>(air: &A, d: u32, k: u32, want: u32)
        where
            A: for<'a> Air<DebugConstraintBuilder<'a, F>>,
        {
            let name = TAGS
                .iter()
                .find(|t| t.value == want)
                .expect("a listed tag")
                .name;
            assert_eq!(accepted(air, d, k), vec![name], "d = {d}, k = {k}");
            assert!(!failures(air, &tag_rows(&[0, want], d, k), &[]).is_empty());
        }
        check(&PkRowAir, 0, 0, TAG_PK);
        check(&PreRowAir, 0, 0, TAG_PRE);
        check(&PreKindRowAir, 0, 0, TAG_PRE);
        check(&PreKindRowAir, 0, 1, TAG_PEND);
        check(&Cm1RowAir, 0, 0, TAG_NOTE);
        for (d, k, tag) in [(0, 0, TAG_NF), (1, 0, TAG_NF_DUMMY), (0, 1, TAG_NF)] {
            check(&NkRowAir, d, k, tag);
        }
        check(&NkKeyRowAir, 0, 0, TAG_NF);
        check(&NkKeyRowAir, 1, 0, TAG_NF_DUMMY);
        check(&NkpRowAir, 0, 0, TAG_NF_PEND);
        check(&NkpRowAir, 0, 1, TAG_NF_PEND);
    }

    test_air!(NonzeroCommitmentAir, 2 * DIGEST + 1, 0, vec![], |b| {
        let main = b.main();
        let l = main.current_slice().to_vec();
        enforce_nonzero_commitment(b, l[2 * DIGEST], &cols(&l, 0), &cols(&l, DIGEST));
    });

    #[test]
    fn enabled_commitment_cannot_be_the_empty_leaf() {
        let mut l = vec![F::ZERO; 2 * DIGEST + 1];
        let check = |l: &[F]| {
            let t = RowMajorMatrix::new(l.repeat(2), l.len());
            failures(&NonzeroCommitmentAir, &t, &[]).is_empty()
        };
        assert!(!check(&l));
        l[2 * DIGEST] = F::ONE;
        assert!(check(&l));
        l[2 * DIGEST] = F::ZERO;
        // Opposite limbs cancel in a plain sum. A witness can select either nonzero limb.
        l[0] = F::NEG_ONE;
        l[DIGEST - 1] = F::ONE;
        l[2 * DIGEST - 1] = F::ONE;
        assert!(check(&l));
        l[0] = F::ZERO;
        l[DIGEST - 1] = F::ZERO;
        assert!(!check(&l));
    }

    /// The `NKP` row hashes the leaf index the accumulators hold (OPEN_QUESTIONS.md Q10): its
    /// index lanes must equal `(lo, hi)`, so two leaves of one pending commitment have two keys.
    #[test]
    fn nkp_row_hashes_the_leaf_index() {
        let rows = |lanes: (u32, u32), acc: (u32, u32)| {
            let mut r = vec![F::ZERO; TW];
            r[0] = F::from_u32(TAG_NF_PEND);
            r[NKP_INDEX_LANE] = F::from_u32(lanes.0);
            r[NKP_INDEX_LANE + 1] = F::from_u32(lanes.1);
            r[34] = F::from_u32(acc.0);
            r[35] = F::from_u32(acc.1);
            r[K] = F::ONE;
            RowMajorMatrix::new([r.clone(), r].concat(), TW)
        };
        assert!(failures(&NkpRowAir, &rows((5, 1), (5, 1)), &[]).is_empty());
        for wrong in [(5, 0), (0, 1), (6, 1), (0, 0)] {
            assert!(!failures(&NkpRowAir, &rows(wrong, (5, 1)), &[]).is_empty());
        }
    }
}
