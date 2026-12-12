//! Field helpers of the Solidity verifier generators: packed wide words, Frobenius rows,
//! inversion by the norm, periodic-column coefficients and the quotient-recomposition constants.

use p3_field::{BasedVectorSpace, Field, PrimeCharacteristicRing, PrimeField32, TwoAdicField};

use crate::evm::shape::Shape;
use crate::{EF, F};

/// Multiplication of two canonical quintic elements, used in both Solidity generators.
pub const EF_MUL_YUL: &str = include_str!("templates/ef_mul.yul");

/// Frobenius rows: FROB[i-1] = (X^p)^i, i = 1..4; φ(a) = a_0 + Σ a_i·FROB[i-1].
/// Lanes of 85 bits from the bottom as a 256-bit word (hi, lo 128-bit halves).
pub fn wide_word(lanes: &[u128]) -> (u128, u128) {
    let mut w = [0u8; 32]; // big endian
    for (i, &l) in lanes.iter().enumerate() {
        for bit in 0..64 {
            if (l >> bit) & 1 == 1 {
                let pos = 85 * i + bit;
                w[31 - pos / 8] |= 1 << (pos % 8);
            }
        }
    }
    (
        u128::from_be_bytes(w[..16].try_into().unwrap()),
        u128::from_be_bytes(w[16..].try_into().unwrap()),
    )
}

pub fn frobenius_rows() -> [EF; 4] {
    let x = <EF as BasedVectorSpace<F>>::ith_basis_element(1).unwrap();
    let xp = x.exp_u64(F::ORDER_U32 as u64);
    let mut out = [EF::ZERO; 4];
    let mut acc = EF::ONE;
    for o in out.iter_mut() {
        acc *= xp;
        *o = acc;
    }
    out
}

pub fn frobenius(a: EF) -> EF {
    let c = <EF as BasedVectorSpace<F>>::as_basis_coefficients_slice(&a);
    let rows = frobenius_rows();
    EF::from(c[0]) + (1..5).map(|i| rows[i - 1] * c[i]).sum::<EF>()
}

/// Inversion as the verifier computes it: r = φ(a)φ²(a)φ³(a)φ⁴(a) is a^{-1}·N(a), and
/// N(a) = a·r lies in the base field.
pub fn inverse_via_norm(a: EF) -> EF {
    let t = frobenius(a);
    let s = t * frobenius(t);
    let r = s * frobenius(frobenius(s));
    let n = <EF as BasedVectorSpace<F>>::as_basis_coefficients_slice(&(a * r))[0];
    r * n.inverse()
}

/// Coefficients (degree < n) of the periodic columns, interpolated over the subgroup of size n.
pub fn periodic_coefficients(columns: &[Vec<F>], log_n: usize) -> Vec<Vec<F>> {
    let n = 1usize << log_n;
    let winv = F::two_adic_generator(log_n).inverse();
    let ninv = F::from_usize(n).inverse();
    columns
        .iter()
        .map(|col| {
            (0..n)
                .map(|k| {
                    let wk = winv.exp_u64(k as u64);
                    let mut acc = F::ZERO;
                    let mut pw = F::ONE;
                    for v in col.iter() {
                        acc += *v * pw;
                        pw *= wk;
                    }
                    acc * ninv
                })
                .collect()
        })
        .collect()
}

/// Quotient recomposition: shifts s_j = GEN·g^j (g of order 2^log_q), QS_j = s_j^{-n},
/// QC_i = Π_{j≠i} 1/((s_i/s_j)^n - 1).
pub fn quotient_constants(shape: &Shape) -> (Vec<F>, Vec<F>) {
    let n = shape.chunks;
    let log_q = shape.degree_bits + n.ilog2() as usize - 1;
    let g = F::two_adic_generator(log_q);
    let shifts: Vec<F> = (0..n).map(|i| F::GENERATOR * g.exp_u64(i as u64)).collect();
    let qs = shifts
        .iter()
        .map(|s| s.inverse().exp_power_of_2(shape.log_n))
        .collect();
    let qc = (0..n)
        .map(|i| {
            (0..n)
                .filter(|&j| j != i)
                .map(|j| {
                    ((shifts[i] * shifts[j].inverse()).exp_power_of_2(shape.log_n) - F::ONE)
                        .inverse()
                })
                .product()
        })
        .collect();
    (qs, qc)
}

pub fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}
