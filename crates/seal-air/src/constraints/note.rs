//! Note hashing: the shape of the permutation inputs that commit to a note or derive its
//! nullifier, and their links to neighbouring rows.

use p3_air::AirBuilder;
use p3_field::PrimeCharacteristicRing;

use crate::params::{
    ASSET_LIMBS, BLOCK_LIMBS, DIGEST, DOMAIN_LIMBS, SCOPE_LEN, SCOPE_WORDS, SK_WORDS, TAG_NF,
    TAG_NF_DUMMY, TAG_NF_PEND, TAG_NOTE, TAG_PEND, TAG_PK, TAG_PRE,
};
use crate::trace::blake3::STATE;
pub const NK_SCOPE_LANE: usize = DOMAIN_LIMBS + SK_WORDS + 4;
pub const NKP_SCOPE_LANE: usize = DOMAIN_LIMBS + DIGEST;
pub const NKP_INDEX_LANE: usize = NKP_SCOPE_LANE + SCOPE_WORDS;

fn tag<AB: AirBuilder>(b: &mut AB, input: &[AB::Var], first: u32, second: u32, choose: AB::Expr) {
    for i in 0..DOMAIN_LIMBS {
        let x = AB::Expr::from_u16((first.swap_bytes() >> (i * 16)) as u16);
        let y = AB::Expr::from_u16((second.swap_bytes() >> (i * 16)) as u16);
        b.assert_eq(input[i], x.clone() + choose.clone() * (y - x));
    }
}
fn domain<AB: AirBuilder>(b: &mut AB, input: &[AB::Var], value: u32) {
    tag(b, input, value, value, AB::Expr::ZERO)
}
fn index_words<AB: AirBuilder>(
    b: &mut AB,
    input: &[AB::Var],
    offset: usize,
    (lo, hi): (AB::Var, AB::Var),
) {
    b.assert_eq(input[offset], lo);
    b.assert_zero(input[offset + 1]);
    b.assert_eq(input[offset + 2], hi);
    b.assert_zero(input[offset + 3]);
}

/// The linking row decomposes the last sixteen message limbs into bits. Keep the high bits
/// zero so each asset or scope word has exactly one encoding below the field modulus.
pub fn bind_words<AB: AirBuilder, S: Into<AB::Expr> + Copy>(
    b: &mut AB,
    row: &[AB::Var],
    start: usize,
    words: &[S],
    bits: usize,
) {
    assert!(start >= DIGEST && start + words.len() * 2 <= BLOCK_LIMBS);
    for (i, &word) in words.iter().enumerate() {
        let lhs = start + 2 * i;
        let high: AB::Expr = row[lhs + 1].into();
        b.assert_eq(row[lhs].into() + high.mul_2exp_u64(16), word.into());
        for bit in bits..32 {
            b.assert_zero(row[STATE + 16 * (lhs - DIGEST) + bit]);
        }
    }
}

/// A share is eight little-endian 16-bit limbs encoded as zero-extended u32 words.
pub fn bind_shares<AB: AirBuilder>(b: &mut AB, msg: &[AB::Var], limbs: &[AB::Var]) {
    for (i, &limb) in limbs.iter().enumerate() {
        b.assert_eq(msg[DIGEST + i * 2], limb);
        b.assert_zero(msg[DIGEST + i * 2 + 1]);
    }
}

pub fn enforce_nk_row<AB: AirBuilder, S: Into<AB::Expr> + Copy>(
    b: &mut AB,
    input: &[AB::Var; BLOCK_LIMBS],
    out: &[AB::Var; DIGEST],
    (d, k): (AB::Var, AB::Var),
    index: (AB::Var, AB::Var),
    c: &[AB::Var; DIGEST],
    scope: &[S],
    row: &[AB::Var],
) {
    tag(b, input, TAG_NF, TAG_NF_DUMMY, d.into());
    index_words(b, input, DOMAIN_LIMBS + SK_WORDS, index);
    bind_words(b, row, NK_SCOPE_LANE, &scope[..SCOPE_LEN], 30);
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
pub fn enforce_owner_link<AB: AirBuilder, P: Into<AB::Expr> + Copy>(
    b: &mut AB,
    pk: &[AB::Var; DIGEST],
    pair: &[AB::Var; BLOCK_LIMBS],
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
pub fn enforce_owner_select<AB: AirBuilder>(
    b: &mut AB,
    pair: &[AB::Var; BLOCK_LIMBS],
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
pub fn enforce_pre_row_kind<AB: AirBuilder>(
    b: &mut AB,
    input: &[AB::Var; BLOCK_LIMBS],
    k: AB::Var,
) {
    tag(b, input, TAG_PRE, TAG_PEND, k.into());
}

/// `NKP` row: input `TAG_NF_PEND ‖ pre ‖ scope ‖ lo ‖ hi` with `index = (lo, hi)` the
/// accumulators, which still hold the leaf index the `NK` row hashed (docs/SPEC.md §1.7,
/// OPEN_QUESTIONS.md Q10); the register `c` is the output when the input is pending
/// (`k·(c − out) = 0`). The `pre` lanes are chained in from the `PRE` row and on to the `CM1`
pub fn enforce_nkp_row<AB: AirBuilder, S: Into<AB::Expr> + Copy>(
    b: &mut AB,
    input: &[AB::Var; BLOCK_LIMBS],
    out: &[AB::Var; DIGEST],
    k: AB::Var,
    index: (AB::Var, AB::Var),
    c: &[AB::Var; DIGEST],
    scope: &[S],
    row: &[AB::Var],
) {
    domain(b, input, TAG_NF_PEND);
    bind_words(b, row, NKP_SCOPE_LANE, &scope[..SCOPE_LEN], 30);
    index_words(b, input, NKP_INDEX_LANE, index);
    for j in 0..DIGEST {
        b.assert_zero(k.into() * (c[j].into() - out[j].into()));
    }
}

pub fn enforce_same_sk<AB: AirBuilder>(
    b: &mut AB,
    nk_input: &[AB::Var; BLOCK_LIMBS],
    pk_input: &[AB::Var; BLOCK_LIMBS],
) {
    for j in DOMAIN_LIMBS..DOMAIN_LIMBS + SK_WORDS {
        b.assert_eq(pk_input[j], nk_input[j]);
    }
}

pub fn enforce_pk_row<AB: AirBuilder>(b: &mut AB, input: &[AB::Var; BLOCK_LIMBS]) {
    domain(b, input, TAG_PK);
    for j in DOMAIN_LIMBS + SK_WORDS..BLOCK_LIMBS {
        b.assert_zero(input[j]);
    }
}

/// `PRE` row: input `TAG_PRE ‖ pk ‖ blind`, so only the holder of `sk` opens the note.
/// 1 constraint, degree 1 (the `pk` lanes are chained from the `PK` row).
pub fn enforce_pre_row<AB: AirBuilder>(b: &mut AB, input: &[AB::Var; BLOCK_LIMBS]) {
    domain(b, input, TAG_PRE);
}

/// Chaining: `lanes[j] = out[j]`, the previous block's digest feeding the next block.
pub fn enforce_chain<AB: AirBuilder>(b: &mut AB, out: &[AB::Var; DIGEST], lanes: &[AB::Var]) {
    for j in 0..DIGEST {
        b.assert_eq(lanes[j], out[j]);
    }
}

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

pub fn enforce_cm1_row<AB: AirBuilder>(
    b: &mut AB,
    input: &[AB::Var; BLOCK_LIMBS],
    asset: &[AB::Var; ASSET_LIMBS],
    row: &[AB::Var],
) {
    domain(b, input, TAG_NOTE);
    bind_words(b, row, DOMAIN_LIMBS + DIGEST, asset, 27);
    b.assert_zero(input[BLOCK_LIMBS - 2]);
    b.assert_zero(input[BLOCK_LIMBS - 1]);
}

/// `NK` row with the key in a register (ConsolidateAir, docs/SPEC.md §6.5): input
/// `tag(d) ‖ sk ‖ lo ‖ hi ‖ scope` with `tag = TAG_NF + d·(TAG_NF_DUMMY − TAG_NF)`, the key
/// lanes equal to the register `sk` and `index = (lo, hi)` the accumulators; `d` boolean. The
pub fn enforce_nk_row_key<AB: AirBuilder, S: Into<AB::Expr> + Copy>(
    b: &mut AB,
    input: &[AB::Var; BLOCK_LIMBS],
    d: AB::Var,
    index: (AB::Var, AB::Var),
    sk: &[AB::Var; SK_WORDS],
    scope: &[S],
    row: &[AB::Var],
) {
    tag(b, input, TAG_NF, TAG_NF_DUMMY, d.into());
    for j in 0..SK_WORDS {
        b.assert_eq(input[DOMAIN_LIMBS + j], sk[j]);
    }
    index_words(b, input, DOMAIN_LIMBS + SK_WORDS, index);
    bind_words(b, row, NK_SCOPE_LANE, &scope[..SCOPE_LEN], 30);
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

    use crate::trace::blake3::{OUT, WIDTH, pair};
    const D: usize = WIDTH;
    const K: usize = D + 1;
    const LO: usize = K + 1;
    const HI: usize = LO + 1;
    const KEY: usize = HI + 1;
    const ASSET: usize = KEY + SK_WORDS;
    const SCOPE: usize = ASSET + ASSET_LIMBS;
    const TW: usize = SCOPE + SCOPE_LEN;

    fn cols<T: Copy, const N: usize>(r: &[T], off: usize) -> [T; N] {
        core::array::from_fn(|j| r[off + j])
    }
    test_air!(RowsAir, TW, 0, Vec::new(), |b| {
        let main = b.main();
        let (l, n) = (main.current_slice().to_vec(), main.next_slice().to_vec());
        let mut f = b.when_first_row();
        enforce_nk_row(
            &mut f,
            &cols(&l, 0),
            &cols(&l, OUT),
            (l[D], l[K]),
            (l[LO], l[HI]),
            &cols(&l, KEY),
            &l[SCOPE..],
            &l,
        );
        enforce_same_sk(&mut f, &cols(&l, 0), &cols(&n, 0));
        enforce_pk_row(&mut f, &cols(&n, 0));
    });
    test_air!(ChainAir, TW, 0, Vec::new(), |b| {
        let main = b.main();
        let (l, n) = (main.current_slice().to_vec(), main.next_slice().to_vec());
        enforce_chain(b, &cols(&l, OUT), &n[..DIGEST]);
        enforce_chain_unless(b, l[D], &cols(&l, OUT), &n[DIGEST..2 * DIGEST]);
        enforce_cm1_row(b, &cols(&l, 0), &cols(&l, ASSET), &l);
    });
    #[test]
    fn counts_and_degrees() {
        assert_eq!(shape(&RowsAir), (40 + 16 + 16, 3));
        assert_eq!(shape(&ChainAir), (DIGEST * 2 + 40, 2));
    }
    fn nk_rows(tag: u32, d: u32) -> RowMajorMatrix<F> {
        let mut r0 = vec![F::ZERO; TW];
        r0[..2].copy_from_slice(&pair(tag.swap_bytes()));
        r0[2..2 + SK_WORDS].fill(F::from_u32(77));
        r0[D] = F::from_u32(d);
        let mut r1 = vec![F::ZERO; TW];
        r1[..2].copy_from_slice(&pair(TAG_PK.swap_bytes()));
        r1[2..2 + SK_WORDS].fill(F::from_u32(77));
        RowMajorMatrix::new([r0, r1].concat(), TW)
    }
    #[test]
    fn nk_tag_follows_the_dummy_bit() {
        for (d, tag, other) in [(0, TAG_NF, TAG_NF_DUMMY), (1, TAG_NF_DUMMY, TAG_NF)] {
            assert!(failures(&RowsAir, &nk_rows(tag, d), &[]).is_empty());
            assert!(!failures(&RowsAir, &nk_rows(other, d), &[]).is_empty());
        }
        let mut t = nk_rows(TAG_NF, 0);
        t.values[TW + 3] += F::ONE;
        assert_eq!(failures(&RowsAir, &t, &[]), vec![41]);
        let mut t = nk_rows(TAG_NF, 2);
        let first = pair(TAG_NF.swap_bytes());
        let second = pair(TAG_NF_DUMMY.swap_bytes());
        for i in 0..DOMAIN_LIMBS {
            t.values[i] = first[i] + F::TWO * (second[i] - first[i]);
        }
        assert_eq!(failures(&RowsAir, &t, &[]), vec![37]);
        let mut t = nk_rows(TAG_NF_DUMMY, 1);
        t.values[K] = F::ONE;
        assert_eq!(failures(&RowsAir, &t, &[]), vec![39]);
    }

    fn key_nk_row(tag: u32, d: u32) -> RowMajorMatrix<F> {
        let mut r = vec![F::ZERO; TW];
        r[..2].copy_from_slice(&pair(tag.swap_bytes()));
        r[2..2 + SK_WORDS].fill(F::from_u32(77));
        r[2 + SK_WORDS] = F::from_u32(5);
        r[LO] = F::from_u32(5);
        r[D] = F::from_u32(d);
        r[KEY..ASSET].fill(F::from_u32(77));
        RowMajorMatrix::new([r.clone(), r].concat(), TW)
    }
    #[test]
    fn nk_row_with_key_register() {
        assert_eq!(shape(&NkKeyRowAir), (38, 2));
        for (d, tag, other) in [(0, TAG_NF, TAG_NF_DUMMY), (1, TAG_NF_DUMMY, TAG_NF)] {
            assert!(failures(&NkKeyRowAir, &key_nk_row(tag, d), &[]).is_empty());
            assert!(!failures(&NkKeyRowAir, &key_nk_row(other, d), &[]).is_empty());
        }
        let mut t = key_nk_row(TAG_NF, 0);
        t.values[KEY + 1] += F::ONE;
        assert_eq!(failures(&NkKeyRowAir, &t, &[]), vec![3]);
        let mut t = key_nk_row(TAG_NF, 0);
        t.values[2 + SK_WORDS] += F::ONE;
        assert_eq!(failures(&NkKeyRowAir, &t, &[]), vec![18]);
    }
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
        enforce_cm1_row(b, &cols(&l, 0), &cols(&l, ASSET), &l);
    });
    test_air!(NkRowAir, TW, 0, Vec::new(), |b| {
        let l = b.main().current_slice().to_vec();
        enforce_nk_row(
            b,
            &cols(&l, 0),
            &cols(&l, OUT),
            (l[D], l[K]),
            (l[LO], l[HI]),
            &cols(&l, KEY),
            &l[SCOPE..],
            &l,
        );
    });
    test_air!(NkKeyRowAir, TW, 0, Vec::new(), |b| {
        let l = b.main().current_slice().to_vec();
        enforce_nk_row_key(
            b,
            &cols(&l, 0),
            l[D],
            (l[LO], l[HI]),
            &cols(&l, KEY),
            &l[SCOPE..],
            &l,
        );
    });
    test_air!(NkpRowAir, TW, 0, Vec::new(), |b| {
        let l = b.main().current_slice().to_vec();
        enforce_nkp_row(
            b,
            &cols(&l, 0),
            &cols(&l, OUT),
            l[K],
            (l[LO], l[HI]),
            &cols(&l, KEY),
            &l[SCOPE..],
            &l,
        );
    });

    fn tag_rows(lanes: &[u32], d: u32, k: u32) -> RowMajorMatrix<F> {
        let mut r = vec![F::ZERO; TW];
        for (j, &x) in lanes.iter().enumerate() {
            r[2 * j..2 * j + 2].copy_from_slice(&pair(x.swap_bytes()));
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
            r[..2].copy_from_slice(&pair(TAG_NF_PEND.swap_bytes()));
            r[NKP_INDEX_LANE] = F::from_u32(lanes.0);
            r[NKP_INDEX_LANE + 2] = F::from_u32(lanes.1);
            r[LO] = F::from_u32(acc.0);
            r[HI] = F::from_u32(acc.1);
            r[K] = F::ONE;
            RowMajorMatrix::new([r.clone(), r].concat(), TW)
        };
        assert!(failures(&NkpRowAir, &rows((5, 1), (5, 1)), &[]).is_empty());
        for wrong in [(5, 0), (0, 1), (6, 1), (0, 0)] {
            assert!(!failures(&NkpRowAir, &rows(wrong, (5, 1)), &[]).is_empty());
        }
    }
}
