//! Constraint system for the 32-row, 64-byte BLAKE3 hash.
//! A and C are pairs of little-endian u16 limbs. B and D are individual bits.
//! XOR rotations constrain the range of the new A and C implicitly.

use crate::trace::blake3::*;
use p3_air::utils::{add2, add3, pack_bits_le, xor_32_shift};
use p3_air::{AirBuilder, WindowAccess};
use p3_field::PrimeCharacteristicRing;

fn slice<T, const N: usize>(row: &[T], start: usize) -> &[T; N] {
    row[start..][..N].try_into().expect("fixed width")
}

struct Quarter<'a, V> {
    a: &'a [V; 2],
    b: &'a [V; 32],
    c: &'a [V; 2],
    d: &'a [V; 32],
}

impl<'a, V> Quarter<'a, V> {
    fn new(row: &'a [V], off: usize, j: usize, rotation: usize) -> Self {
        let index = |k| (j + rotation * k) % 4;
        Self {
            a: slice(row, off + A + j * 2),
            b: slice(row, off + B + index(1) * 32),
            c: slice(row, off + C + index(2) * 2),
            d: slice(row, off + D + index(3) * 32),
        }
    }
}
fn packed<AB: AirBuilder>(bits: &[AB::Var; 32]) -> [AB::Expr; 2] {
    core::array::from_fn(|i| pack_bits_le(bits[16 * i..][..16].iter().copied()))
}

fn half<AB: AirBuilder>(
    b: &mut AB,
    from: &Quarter<AB::Var>,
    to: &Quarter<AB::Var>,
    msg: &[AB::Var],
    r: usize,
    s: usize,
) {
    add3(
        b,
        to.a,
        from.a,
        &packed::<AB>(from.b),
        &[msg[0].into(), msg[1].into()],
    );
    xor_32_shift(b, to.a, from.d, to.d, r);
    add2(b, to.c, from.c, &packed::<AB>(to.d));
    xor_32_shift(b, to.c, from.b, to.b, s);
}

/// Constrain one lane of the compression step shared by both hashing tables.
pub fn enforce_half_step<AB: AirBuilder>(
    builder: &mut AB,
    local: &[AB::Var],
    next: &[AB::Var],
    state: usize,
    schedule: usize,
    lane: usize,
    step: usize,
) {
    let (rotation, offset, r, s) =
        [(0, 0, 16, 12), (3, 2, 8, 7), (0, 16, 16, 12), (1, 18, 8, 7)][step];
    let from = Quarter::new(local, state, lane, 0);
    let to = Quarter::new(next, state, lane, rotation);
    let word = &local[schedule + offset + 4 * lane..];
    half(builder, &from, &to, word, r, s);
}

fn initialize<AB: AirBuilder>(b: &mut AB, v: &Quarter<AB::Var>, i: usize) {
    for j in 0..2 {
        let init = AB::Expr::from_u16((IV[i] >> (16 * j)) as u16);
        b.assert_eq(v.a[j], init.clone());
        b.assert_eq(v.c[j], init);
    }
    for j in 0..32 {
        b.assert_eq(v.b[j], AB::Expr::from_u32((IV[i + 4] >> j) & 1));
        b.assert_eq(v.d[j], AB::Expr::from_u32((INITIAL_D[i] >> j) & 1));
    }
}

fn root<AB: AirBuilder>(b: &mut AB, v: &Quarter<AB::Var>, j: usize, l: &[AB::Var], n: &[AB::Var]) {
    let a = slice(n, STATE + j * 32);
    let c = slice(n, STATE + 128 + j * 32);
    b.assert_bools(*a);
    b.assert_bools(*c);
    for k in 0..2 {
        b.assert_eq(v.a[k], packed::<AB>(a)[k].clone());
        b.assert_eq(v.c[k], packed::<AB>(c)[k].clone());
        for (lhs, rhs, offset) in [(a, c, 0), (v.b, v.d, 8)] {
            let xor = (16 * k..16 * k + 16).map(|i| lhs[i].into().xor(&rhs[i].into()));
            let word = OUT + offset + 2 * j + k;
            b.assert_eq(l[word], pack_bits_le::<AB::Expr, _, _>(xor));
            b.assert_eq(n[word], l[word]);
        }
    }
}

/// The Solidity loop fold mirrors this exact prefix of the constraint stream.
/// Each half G emits two addition checks, 32 bit checks and two XOR limb checks
/// for each of the two addition/rotation pairs.
pub const fn num_constraints(width: usize) -> usize {
    let keep = LIMBS + width - WIDTH;
    let message = LIMBS * (3 + 16 + 1);
    let init = 4 + 64;
    let root = 64 + 2 * (2 + 4);
    let half_g = 2 * (2 + 32 + 2);
    keep + 16 + message + 4 * (init + root + 4 * half_g)
}

pub fn enforce<AB: AirBuilder>(builder: &mut AB, statement_selectors: usize) {
    let main = builder.main();
    let (l, n) = (main.current_slice(), main.next_slice());
    let per: [AB::PeriodicVar; SELECTORS] =
        core::array::from_fn(|i| builder.periodic_values()[statement_selectors + i]);
    let mut keep = builder.when(AB::Expr::ONE - per[LINK].into());
    for i in (MSG..MSG + LIMBS).chain(WIDTH..l.len()) {
        keep.assert_eq(l[i], n[i]);
    }
    let mut pass = builder.when(per[BITS].into() + per[MSG_LO].into());
    for i in OUT..OUT + 16 {
        pass.assert_eq(l[i], n[i]);
    }
    let hold = per[HALF].into() + per[HALF + 1].into() + per[HALF + 2].into();
    for i in 0..LIMBS {
        builder
            .when(per[FIRST])
            .assert_eq(l[SCHEDULE + i], l[MSG + i]);
        builder
            .when(hold.clone())
            .assert_eq(n[SCHEDULE + i], l[SCHEDULE + i]);
        builder
            .when(per[HALF + 3])
            .assert_eq(n[SCHEDULE + i], l[SCHEDULE + 2 * PERMUTE[i / 2] + i % 2]);
        let mut b = builder.when(per[MSG_LO + i / 16]);
        let bits: &[AB::Var; 16] = slice(l, STATE + 16 * (i % 16));
        b.assert_bools(*bits);
        b.assert_eq(
            l[MSG + i],
            pack_bits_le::<AB::Expr, _, _>(bits.iter().copied()),
        );
    }
    for j in 0..4 {
        let v = Quarter::new(l, STATE, j, 0);
        initialize(&mut builder.when(per[FIRST]), &v, j);
        root(&mut builder.when(per[ROOT]), &v, j, l, n);
        for step in 0..4 {
            enforce_half_step(
                &mut builder.when(per[HALF + step]),
                l,
                n,
                STATE,
                SCHEDULE,
                j,
                step,
            );
        }
    }
}
