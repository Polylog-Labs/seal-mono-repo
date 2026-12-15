//! Standard unkeyed BLAKE3 on a single full 64-byte message.
//!
//! A round takes four rows. Each row computes one half of four Gs in parallel.
//! A block contains seven rounds, the final XOR, a row for the output bits and
//! two rows to decompose the message. The last row links to the next statement.
//! Counter zero, with CHUNK_START, CHUNK_END and ROOT, gives the full 32-byte hash.

use crate::F;
use alloc::vec;
use alloc::vec::Vec;
use p3_field::{PrimeCharacteristicRing, PrimeField32};

pub const STEPS: usize = 32;
pub const WORDS: usize = 16;
pub const LIMBS: usize = WORDS * 2;
pub const MSG: usize = 0;
pub const SCHEDULE: usize = MSG + LIMBS;
pub const OUT: usize = SCHEDULE + LIMBS;
pub const STATE: usize = OUT + LIMBS / 2;
pub const A: usize = 0;
pub const B: usize = A + 4 * 2;
pub const C: usize = B + 4 * 32;
pub const D: usize = C + 4 * 2;
pub const STATE_SIZE: usize = D + 4 * 32;
pub const WIDTH: usize = STATE + STATE_SIZE;
/// The linking row decomposes the second 32 bytes of the input. The last 16
/// state columns hold auxiliary witnesses for the note constraints.
pub const AUX: usize = STATE + 256;
pub const PERMUTE: [usize; 16] = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8];
pub const IV: [u32; 8] = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];
pub const INITIAL_D: [u32; 4] = [0, 0, 64, 1 | 2 | 8];

pub const FIRST: usize = 0;
pub const HALF: usize = 1;
pub const ROOT: usize = HALF + 4;
pub const BITS: usize = ROOT + 1;
pub const MSG_LO: usize = BITS + 1;
pub const LINK: usize = MSG_LO + 1;
pub const SELECTORS: usize = LINK + 1;

/// The statement's transition is always from the linking row to the start of the next block.
/// Dense hash selectors repeat every 32 rows even when the statement's period is longer.
pub fn expand(mut selectors: Vec<Vec<F>>) -> Vec<Vec<F>> {
    for col in &mut selectors {
        let mut expanded = vec![F::ZERO; col.len() * STEPS];
        for (i, value) in col.iter().enumerate() {
            expanded[(i + 1) * STEPS - 1] = *value;
        }
        *col = expanded;
    }
    let mut hash = vec![vec![F::ZERO; STEPS]; SELECTORS];
    hash[FIRST][0] = F::ONE;
    for i in 0..28 {
        hash[HALF + i % 4][i] = F::ONE;
    }
    for i in 0..4 {
        hash[ROOT + i][28 + i] = F::ONE;
    }
    selectors.extend(hash);
    selectors
}

pub fn input<T: Copy>(row: &[T]) -> [T; LIMBS] {
    core::array::from_fn(|j| row[MSG + j])
}
pub fn output<T: Copy>(row: &[T]) -> [T; LIMBS / 2] {
    core::array::from_fn(|j| row[OUT + j])
}
pub fn pair(word: u32) -> [F; 2] {
    [F::from_u16(word as u16), F::from_u16((word >> 16) as u16)]
}
pub fn bits(row: &mut [F], offset: usize, x: u32) {
    for j in 0..32 {
        row[offset + j] = F::from_bool((x >> j) & 1 != 0);
    }
}
pub fn write(row: &mut [F], offset: usize, col: usize, [a, b, c, d]: [u32; 4]) {
    row[offset + A + 2 * col..][..2].copy_from_slice(&pair(a));
    row[offset + C + 2 * col..][..2].copy_from_slice(&pair(c));
    bits(row, offset + B + 32 * col, b);
    bits(row, offset + D + 32 * col, d);
}
fn half([a, b, c, d]: [u32; 4], x: u32, r: u32, s: u32) -> [u32; 4] {
    let a = a.wrapping_add(b).wrapping_add(x);
    let d = (d ^ a).rotate_right(r);
    let c = c.wrapping_add(d);
    let b = (b ^ c).rotate_right(s);
    [a, b, c, d]
}

/// Record and advance one of the four steps of a BLAKE3 round.
/// Both fixed messages and general compressions use this exact state layout.
pub fn write_half_step(
    row: &mut [F],
    offset: usize,
    state: &mut [[u32; 4]; 4],
    m: &mut [u32; 16],
    step: usize,
) {
    let old = *state;

    let (r, s, rotate) = [(16, 12, 0), (8, 7, 3), (16, 12, 0), (8, 7, 1)][step];
    for j in 0..4 {
        write(row, offset, j, old[j]);
        let q = (step / 2) * 8 + 2 * j + step % 2;
        let after = half(old[j], m[q], r, s);
        for k in 0..4 {
            state[(j + rotate * k) % 4][k] = after[k];
        }
    }
    if step == 3 {
        *m = PERMUTE.map(|i| m[i]);
    }
}

/// The native wallet hashes through the BLAKE3 crate. This separate trace writer
/// records both halves of every G operation and the changing message schedule.
pub fn write_block(rows: &mut [F], width: usize, input: &[F; LIMBS], aux: &[F; 16], extra: &[F]) {
    assert_eq!(rows.len(), width * STEPS);
    let mut m: [u32; 16] = core::array::from_fn(|i| {
        let lo = input[2 * i].as_canonical_u32();
        let hi = input[2 * i + 1].as_canonical_u32();
        assert!(lo < 65536 && hi < 65536);
        lo | (hi << 16)
    });
    let mut state: [[u32; 4]; 4] =
        core::array::from_fn(|i| [IV[i], IV[i + 4], IV[i], INITIAL_D[i]]);
    for (t, row) in rows.chunks_exact_mut(width).enumerate() {
        row[MSG..][..LIMBS].copy_from_slice(input);
        row[WIDTH..].copy_from_slice(extra);
        if t < 28 {
            for i in 0..16 {
                row[SCHEDULE + 2 * i..][..2].copy_from_slice(&pair(m[i]));
            }
            write_half_step(row, STATE, &mut state, &mut m, t % 4);
        } else if t == 28 {
            for i in 0..16 {
                row[SCHEDULE + 2 * i..][..2].copy_from_slice(&pair(m[i]));
            }
            for (j, &[a, b, c, d]) in state.iter().enumerate() {
                write(row, STATE, j, state[j]);
                row[OUT + 2 * j..][..2].copy_from_slice(&pair(a ^ c));
                row[OUT + 8 + 2 * j..][..2].copy_from_slice(&pair(b ^ d));
            }
        } else if t == 29 {
            for (j, &[a, _, c, _]) in state.iter().enumerate() {
                bits(row, STATE + j * 32, a);
                bits(row, STATE + 128 + j * 32, c);
            }
        } else {
            for i in 0..8 {
                let start = (t - 30) * 16 + 2 * i;
                let word =
                    input[start].as_canonical_u32() | (input[start + 1].as_canonical_u32() << 16);
                bits(row, STATE + 32 * i, word);
            }
            if t == STEPS - 1 {
                row[AUX..][..16].copy_from_slice(aux);
            }
        }
    }
    let first = 28 * width + OUT;
    for delta in 1..4 {
        rows.copy_within(first..first + 16, first + delta * width);
    }
}
