//! Shares: 16-bit limb range checks on rows, the running per-limb balance and conservation
//! with carries (docs/SPEC.md §2.6).

use p3_air::AirBuilder;
use p3_field::PrimeCharacteristicRing;

use crate::params::{LIMB_BITS, SHARE_LIMBS};

/// Range row: the 16 input lanes are bits, `Σ_b 2^b · lane_b = r[0]`, and `r` rotates,
/// `r_next[m] = r[(m + 1) mod 8]`. After 8 range rows `r` is back to its first value, and
/// every limb has been decomposed once. 25 constraints: 16 of degree 2, 9 of degree 1.
pub fn enforce_range_row<AB: AirBuilder>(
    b: &mut AB,
    lanes: &[AB::Var; 16],
    r: &[AB::Var],
    r_next: &[AB::Var],
) {
    for j in 0..LIMB_BITS {
        b.assert_bool(lanes[j]);
    }
    let mut acc = AB::Expr::ZERO;
    for j in 0..LIMB_BITS {
        acc += lanes[j].into() * AB::Expr::from_u32(1 << j);
    }
    b.assert_eq(acc, r[0]);
    for m in 0..SHARE_LIMBS {
        b.assert_eq(r_next[m], r[(m + 1) % SHARE_LIMBS]);
    }
}

/// Running balance: `s_next = s + sigma · r` with the periodic `sigma` (+1 on input `CM` rows,
/// −1 on output `CM` rows, 0 elsewhere). 8 constraints, degree 2.
pub fn enforce_accumulate<AB: AirBuilder>(
    b: &mut AB,
    s: &[AB::Var],
    s_next: &[AB::Var],
    sigma: AB::PeriodicVar,
    r: &[AB::Var],
) {
    for m in 0..SHARE_LIMBS {
        b.assert_eq(s_next[m], s[m].into() + sigma.into() * r[m].into());
    }
}

/// The limbs are zero when `gate` is set (a dummy input). 8 constraints, degree 2.
pub fn enforce_zero_when<AB: AirBuilder>(b: &mut AB, gate: AB::Var, r: &[AB::Var]) {
    for m in 0..SHARE_LIMBS {
        b.assert_zero(gate.into() * r[m].into());
    }
}

// ---- Conservation: 3-bit carries over N_IN + N_OUT up to 9 (docs/SPEC.md §2.6, §6.6) ----

/// Running balance with a selector expression: `s_next = s + sigma · r`. 8 constraints,
/// degree 1 + deg(sigma).
pub fn enforce_accumulate_by<AB: AirBuilder>(
    b: &mut AB,
    s: &[AB::Var],
    s_next: &[AB::Var],
    sigma: AB::Expr,
    r: &[AB::Var],
) {
    for m in 0..SHARE_LIMBS {
        b.assert_eq(s_next[m], s[m].into() + sigma.clone() * r[m].into());
    }
}

/// Signed carries of `width` bits with an offset: for k = 0..7,
/// `s[k] − public_out[k] + c_k = 2^16 · c_{k+1}` (`public_out` 0 when absent),
/// `c_0 = c_8 = 0` and, for k = 1..7, `c_k = Σ_b 2^b · bits[width·(k−1) + b] − offset`.
///
/// With N_IN inputs and N_OUT outputs (a public payout counts as an output), an honest carry
/// lies in `[−(N_OUT − 1), N_IN − 1]`, a range of `N_IN + N_OUT − 1` values: 3 bits with
/// `offset = N_OUT − 1` cover `N_IN + N_OUT ≤ 9`. Every term stays below `2^20` in absolute
/// value, so each equation holds over the integers and they telescope to `Σ in = Σ out`.
/// `7·width + 8` constraints: `7·width` of degree 2 (the bits), 8 of degree 1.
pub fn enforce_conservation_bits<AB: AirBuilder>(
    b: &mut AB,
    s: &[AB::Var],
    public_out: Option<&[AB::PublicVar]>,
    bits: &[AB::Var],
    width: usize,
    offset: u32,
) {
    assert_eq!(bits.len(), width * (SHARE_LIMBS - 1));
    for &x in bits {
        b.assert_bool(x);
    }
    let carry = |k: usize| -> AB::Expr {
        if k == 0 || k == SHARE_LIMBS {
            return AB::Expr::ZERO;
        }
        let mut c = AB::Expr::ZERO;
        for j in 0..width {
            c += bits[width * (k - 1) + j].into() * AB::Expr::from_u32(1 << j);
        }
        c - AB::Expr::from_u32(offset)
    };
    for k in 0..SHARE_LIMBS {
        let paid = public_out.map_or(AB::Expr::ZERO, |p| p[k].into());
        b.assert_eq(
            s[k].into() - paid + carry(k),
            carry(k + 1) * AB::Expr::from_u32(1 << LIMB_BITS),
        );
    }
}

/// Carry bits for [`enforce_conservation_bits`] from the per-limb balance `s[k]` (signed
/// integers). `None` if the balance does not conserve or a carry leaves the encodable range
/// `[−offset, 2^width − 1 − offset]`.
pub fn carry_bits(
    s: &[i64; SHARE_LIMBS],
    width: usize,
    offset: u32,
) -> Option<alloc::vec::Vec<u32>> {
    let mut bits = alloc::vec![0u32; width * (SHARE_LIMBS - 1)];
    let mut c: i64 = 0;
    for k in 0..SHARE_LIMBS {
        let v = s[k] + c;
        if v.rem_euclid(1 << LIMB_BITS) != 0 {
            return None;
        }
        c = v >> LIMB_BITS;
        if k + 1 < SHARE_LIMBS {
            let e = c + offset as i64;
            if !(0..1i64 << width).contains(&e) {
                return None;
            }
            for j in 0..width {
                bits[width * k + j] = ((e >> j) & 1) as u32;
            }
        }
    }
    (c == 0).then_some(bits)
}

#[cfg(test)]
mod tests {
    use alloc::vec;
    use alloc::vec::Vec;

    use p3_air::{AirBuilder, WindowAccess};
    use p3_field::PrimeCharacteristicRing;
    use p3_matrix::dense::RowMajorMatrix;

    use super::*;
    use crate::F;
    use crate::testing::{failures, shape, test_air};

    // Columns: lanes[16], r[8], s[8], g.
    const W: usize = 33;
    test_air!(RangeAir, W, 0, vec![vec![F::ONE; 8]], |b| {
        let main = b.main();
        let (l, n) = (main.current_slice().to_vec(), main.next_slice().to_vec());
        let sel = b.periodic_values()[0];
        let lanes: [AB::Var; 16] = core::array::from_fn(|j| l[j]);
        let mut f = b.when(sel);
        let mut t = f.when_transition();
        enforce_range_row(&mut t, &lanes, &l[16..24], &n[16..24]);
    });
    fn limbs(x: u128) -> [u32; 8] {
        core::array::from_fn(|k| ((x >> (16 * k)) & 0xffff) as u32)
    }

    fn range_trace(x: u128) -> RowMajorMatrix<F> {
        let l = limbs(x);
        let mut rows = Vec::new();
        for t in 0..8 {
            let mut r = vec![F::ZERO; W];
            for j in 0..16 {
                r[j] = F::from_u32((l[t] >> j) & 1);
            }
            for m in 0..8 {
                r[16 + m] = F::from_u32(l[(m + t) % 8]);
            }
            rows.extend(r);
        }
        RowMajorMatrix::new(rows, W)
    }

    #[test]
    fn counts_and_degrees() {
        assert_eq!(shape(&RangeAir), (25, 3));
    }

    #[test]
    fn range_rows_decompose_each_limb() {
        for x in [
            0u128,
            1,
            0xdead_beef_0123_4567_89ab_cdef_f00d_cafe,
            u128::MAX,
        ] {
            assert!(failures(&RangeAir, &range_trace(x), &[]).is_empty());
        }
        // A limb of 2^16 (encoded as limb 0 = 2^16, which no 16 bits reach).
        let mut t = range_trace(5);
        t.values[16] = F::from_u32(1 << 16);
        assert!(failures(&RangeAir, &t, &[]).contains(&16));
        // A non-boolean bit that still sums right: 2·2^0 = 2.
        let mut t = range_trace(2);
        t.values[0] = F::TWO;
        t.values[1] = F::ZERO;
        assert!(failures(&RangeAir, &t, &[]).contains(&0));
    }

    // Columns: bits[21], s[8]; conservation on the first row.
    test_air!(WideAir, 29, 0, Vec::new(), |b| {
        let main = b.main();
        let l = main.current_slice().to_vec();
        let mut f = b.when_first_row();
        enforce_conservation_bits(&mut f, &l[21..29], None, &l[..21], 3, 0);
    });
    // The same with a public payout (TransactAir, docs/SPEC.md §2.6): 8 public limbs.
    test_air!(WidePubAir, 29, 8, Vec::new(), |b| {
        let main = b.main();
        let l = main.current_slice().to_vec();
        let pv = b.public_values().to_vec();
        let mut f = b.when_first_row();
        enforce_conservation_bits(&mut f, &l[21..29], Some(&pv), &l[..21], 3, 3);
    });
    // Columns: s[8], r[8]; the running balance with sigma = 2 (an expression).
    test_air!(AccByAir, 16, 0, Vec::new(), |b| {
        let main = b.main();
        let (l, n) = (main.current_slice().to_vec(), main.next_slice().to_vec());
        let mut t = b.when_transition();
        enforce_accumulate_by(&mut t, &l[..8], &n[..8], AB::Expr::TWO, &l[8..16]);
    });

    fn wide_trace(s: &[i64; 8], bits: &[u32]) -> RowMajorMatrix<F> {
        let mut r: Vec<F> = bits.iter().map(|&x| F::from_u32(x)).collect();
        r.extend(s.iter().map(|&x| F::from_i64(x)));
        RowMajorMatrix::new([r.clone(), r].concat(), 29)
    }

    /// Per-limb balance of 8 inputs and 1 output.
    fn bal(ins: &[u128], out: u128) -> [i64; 8] {
        let (li, lo) = (
            |x: u128, k: usize| ((x >> (16 * k)) & 0xffff) as i64,
            limbs(out),
        );
        core::array::from_fn(|k| ins.iter().map(|&x| li(x, k)).sum::<i64>() - lo[k] as i64)
    }

    #[test]
    fn wide_counts_and_degrees() {
        assert_eq!(shape(&WideAir), (21 + 8, 3)); // times is_first_row
        assert_eq!(shape(&AccByAir), (8, 1)); // a constant sigma: degree 1
    }

    #[test]
    fn eight_into_one_conserves_exactly() {
        // Maximal carries: 8 notes whose sum just fits 128 bits.
        let big = u128::MAX / 8;
        let ins = [big, big, big, big, big, big, big, u128::MAX - 7 * big];
        for (ins, out) in [
            (&ins[..], u128::MAX),
            (&[0xffff; 8][..], 8 * 0xffff),
            (&[0; 8][..], 0),
            (&[1, 2, 3, 4, 5, 6, 7, 8][..], 36),
        ] {
            let s = bal(ins, out);
            let bits = carry_bits(&s, 3, 0).expect("honest carries fit");
            assert!(failures(&WideAir, &wide_trace(&s, &bits), &[]).is_empty());
            // Inflation by one: no carry bits exist, and the honest ones fail.
            let s1 = bal(ins, out.wrapping_add(1));
            assert!(carry_bits(&s1, 3, 0).is_none());
            assert!(!failures(&WideAir, &wide_trace(&s1, &bits), &[]).is_empty());
        }
        // Exhaustive over one boundary: with s = (2^16·c, −c, 0, …), only c in 0..7 conserves.
        for c in -2i64..10 {
            let mut s = [0i64; 8];
            s[0] = c << 16;
            s[1] = -c;
            assert_eq!(
                carry_bits(&s, 3, 0).is_some(),
                (0..8).contains(&c),
                "c = {c}"
            );
        }
        // Signed carries with an offset (N_OUT = 2): 1 + 0xffff = 0x8000 + 0x8000.
        let s = bal(&[1, 0xffff], 0x8000);
        let s: [i64; 8] = core::array::from_fn(|k| s[k] - limbs(0x8000)[k] as i64);
        assert!(carry_bits(&s, 3, 1).is_some());
    }

    /// Two inputs, three outputs and a public payout (TransactAir): carries in [−3, 1].
    #[test]
    fn two_into_three_plus_payout_conserves_exactly() {
        let (a, b0) = (u128::MAX / 2, u128::MAX / 2 + 1);
        let pv = |x: u128| -> Vec<F> { limbs(x).iter().map(|&v| F::from_u32(v)).collect() };
        for (ins, outs, paid) in [
            ([a, b0], [0u128, 0, 0], u128::MAX),
            ([a, b0], [u128::MAX / 3, u128::MAX / 3, u128::MAX / 3], 0),
            ([0xffff, 0xffff], [0x1_0000, 0xfffd, 1], 0),
            ([5, 7], [1, 2, 3], 6),
        ] {
            let s0 = bal(&ins, 0);
            let s: [i64; 8] = core::array::from_fn(|k| {
                s0[k] - outs.iter().map(|&o| limbs(o)[k] as i64).sum::<i64>()
            });
            let net: [i64; 8] = core::array::from_fn(|k| s[k] - limbs(paid)[k] as i64);
            let bits = carry_bits(&net, 3, 3).expect("honest carries fit");
            assert!(failures(&WidePubAir, &wide_trace(&s, &bits), &pv(paid)).is_empty());
            // Paying out one more share: no carry bits exist, and the honest ones fail.
            let net1: [i64; 8] =
                core::array::from_fn(|k| s[k] - limbs(paid.wrapping_add(1))[k] as i64);
            assert!(carry_bits(&net1, 3, 3).is_none());
            assert!(
                !failures(
                    &WidePubAir,
                    &wide_trace(&s, &bits),
                    &pv(paid.wrapping_add(1))
                )
                .is_empty()
            );
        }
    }
}
