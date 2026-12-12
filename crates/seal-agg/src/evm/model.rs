//! The Solidity verifier's arithmetic shortcuts, modelled in Rust and tested against the
//! reference (Plonky3) formulas.

use p3_field::{Field, PrimeCharacteristicRing, TwoAdicField};
use p3_util::reverse_bits_len;

use crate::cfg::{EF, F};

/// FRI fold of one coset group as `la` radix-2 steps (each doubled; one `1/arity` at the end).
///
/// `evals` sit in bit-reversed order over `s·<ω>`, `s = g_(lh+la)^rev(idx, lh)`, `ω` of order
/// `2^la`, so positions (2i, 2i+1) hold (x, -x) with `x = s·ω^rev(i)`. A step maps the pair to
/// `(a + b) + β·(a - b)/x`, the next level being the coset `s²·<ω²>` in the same order, with β².
/// At level `l` pair `i` has `1/x = t^(2^l)·ω^-(2^l·rev_(la-l-1)(i))`, `t = 1/s`.
pub fn fold_pairwise(idx: usize, lh: usize, la: usize, beta: EF, evals: &[EF]) -> EF {
    let s = F::two_adic_generator(lh + la).exp_u64(reverse_bits_len(idx, lh) as u64);
    let t = s.inverse();
    let w_inv = F::two_adic_generator(la).inverse();
    let mut vals = evals.to_vec();
    let mut tl = t;
    let mut bl = beta;
    for lvl in 0..la {
        let n = vals.len() / 2;
        let next: Vec<EF> = (0..n)
            .map(|i| {
                let rev = if la - lvl - 1 == 0 {
                    0
                } else {
                    reverse_bits_len(i, la - lvl - 1)
                };
                let u = tl * w_inv.exp_u64(((1 << lvl) * rev) as u64);
                let (a, b) = (vals[2 * i], vals[2 * i + 1]);
                (a + b) + bl * (a - b) * u
            })
            .collect();
        vals = next;
        tl = tl.square();
        bl = bl.square();
    }
    vals[0] * F::from_usize(1 << la).inverse()
}

#[cfg(test)]
mod tests {
    use rand::rngs::StdRng;
    use rand::{RngExt, SeedableRng};

    use p3_field::{BasedVectorSpace, PrimeField32};
    use seal_core::evm::verify::fold_row_pub;

    use super::*;

    // Same offsets and powers as fri_fold, compared to the Lagrange interpolation below.
    fn fold_stack(idx: usize, lh: usize, la: usize, beta: EF, v: &[EF]) -> EF {
        let u = F::two_adic_generator(lh + la)
            .inverse()
            .exp_u64(reverse_bits_len(idx, lh) as u64);
        let gi4 = F::two_adic_generator(2).inverse();
        let gi8 = F::two_adic_generator(3).inverse();
        let pair = |a: EF, b: EF, x: F, w: EF| a + b + w * (a - b) * x;
        let raw = |i: usize, x: F| pair(v[i], v[i + 1], x, beta);
        let norm = F::from_usize(1 << la).inverse();
        let a = raw(0, u);
        if la == 1 {
            return a * norm;
        }
        let ab = pair(a, raw(2, u * gi4), u.square(), beta.square());
        if la == 2 {
            return ab * norm;
        }
        let t = u * gi8;
        let cd = pair(raw(4, t), raw(6, t * gi4), u.square() * gi4, beta.square());
        pair(ab, cd, u.square().square(), beta.square().square()) * norm
    }

    #[test]
    fn opening_fold_matches_horner_for_all_remainders() {
        let mut rng = StdRng::seed_from_u64(2); // audit-p3: verification only (test vectors)
        let mut element =
            || EF::from_basis_coefficients_fn(|_| F::new(rng.random_range(0..0x7f00_0001u32)));
        let values: Vec<_> = (0..=165).map(|_| element()).collect();
        for alpha in [EF::ZERO, EF::ONE, -EF::ONE, element()] {
            let a2 = alpha.square();
            let a3 = a2 * alpha;
            let a4 = a2.square();
            for n in 0..=values.len() {
                let scalar = |r: EF, &x: &EF| r * alpha + x;
                let mut blocks = values[..n].rchunks_exact(4);
                let r = blocks.by_ref().fold(EF::ZERO, |r, v| {
                    v[0] + alpha * v[1] + a2 * v[2] + a3 * v[3] + a4 * r
                });
                let actual = blocks.remainder().iter().rev().fold(r, scalar);
                assert_eq!(actual, values[..n].iter().rev().fold(EF::ZERO, scalar));
            }
        }
    }

    #[test]
    fn pairwise_fold_matches_lagrange_fold() {
        let mut rng = StdRng::seed_from_u64(1); // audit-p3: verification only (test vectors)
        let mut f = || F::new(rng.random_range(0..0x7f00_0001u32));
        for la in 1..=3 {
            for lh in [8usize, 12, 21] {
                for _ in 0..4 {
                    let idx = (f().as_canonical_u32_() as usize) & ((1 << lh) - 1);
                    let beta = EF::from_basis_coefficients_fn(|_| f());
                    let evals: Vec<EF> = (0..1 << la)
                        .map(|_| EF::from_basis_coefficients_fn(|_| f()))
                        .collect();
                    assert_eq!(
                        fold_stack(idx, lh, la, beta, &evals),
                        fold_row_pub(idx, lh, la, beta, &evals),
                        "stack fold la {la} lh {lh}"
                    );
                    assert_eq!(
                        fold_pairwise(idx, lh, la, beta, &evals),
                        fold_row_pub(idx, lh, la, beta, &evals),
                        "la {la} lh {lh}"
                    );
                }
            }
        }
    }

    trait Canon {
        fn as_canonical_u32_(&self) -> u32;
    }
    impl Canon for F {
        fn as_canonical_u32_(&self) -> u32 {
            PrimeField32::as_canonical_u32(self)
        }
    }
}
