//! Generator of `Poseidon1KB16.sol`: the Poseidon1-16 KoalaBear permutation on the EVM, with
//! the constants the AIR uses (`structured::Tables`). Tested against `hash::permute` by forge
//! (vectors from `seal-stark vectors`).
//!
//! Layout of the computation:
//! * Full rounds: the state is four words of 64-bit lanes (elements 4q..4q+3 in word q, first
//!   element in the top lane). Round constants are added lane-wise, each lane is cubed with
//!   `mulmod`, and the cubes are written twice in a row as 8-byte slots (s ‖ s). The circulant
//!   MDS (entries < 2^7, out_i = Σ_k c_k·s_{i+k}) is then 16 products per output word: the
//!   unaligned word at slot 4q + k holds s_{4q+k..4q+k+3}. Lanes stay < 2^42.
//! * Partial rounds (Plonky3's sparse form): the state is eight words of two 128-bit lanes,
//!   x_m = s_{2m} << 128 | s_{2m+1}. A dot product with constants k is Σ_m x_m·(k_{2m+1} << 128 |
//!   k_{2m}) taken mod 2^256: its top lane is Σ_j s_j·k_j, its bottom lane collects cross terms
//!   that never carry. Nothing is reduced until the terminal full rounds.

use std::fmt::Write as _;

use p3_field::PrimeField32;

use crate::F;
use crate::evm::structured::Tables;
use crate::hash::{DEPTH, ZEROS};

const W: usize = 16;

fn word_lanes(lanes: &[(u32, usize)]) -> [u8; 32] {
    // (value, bit offset from the bottom)
    let mut w = [0u8; 32];
    for &(v, off) in lanes {
        assert!(off % 8 == 0);
        let b = (v as u64).to_be_bytes();
        // value occupies bits [off, off + 32) (it is < 2^32); place its 4 low bytes.
        for i in 0..4 {
            w[31 - off / 8 - i] = b[7 - i];
        }
    }
    w
}

fn u(x: F) -> u32 {
    x.as_canonical_u32()
}

/// The MDS as a circulant first row: mds[i][j] = c[(j - i) mod 16].
fn circulant(t: &Tables) -> [u32; W] {
    let c: [u32; W] = core::array::from_fn(|k| u(t.mds[0][k]));
    for i in 0..W {
        for j in 0..W {
            assert_eq!(
                u(t.mds[i][j]),
                c[(j + W - i) % W],
                "MDS is not circulant as assumed"
            );
        }
    }
    assert!(c.iter().all(|&x| x < 128));
    c
}

pub struct PoseidonSol {
    pub source: String,
    /// `Poseidon1Zeros.sol`: a separate file, so importing it does not pull the legacy-built
    /// hasher into a via-IR compilation unit.
    pub zeros_source: String,
    pub data_bytes: usize,
}

fn hex_word(w: &[u8; 32]) -> String {
    let t: String = w.iter().map(|b| format!("{b:02x}")).collect();
    let t = t.trim_start_matches('0');
    if t.is_empty() {
        "0".into()
    } else {
        format!("0x{t}")
    }
}

pub fn generate() -> PoseidonSol {
    let t = Tables::new();
    let c = circulant(&t);
    assert_eq!(t.rc_full.len(), 8);
    assert_eq!(t.partial_rc.len(), 19);
    let lanes64 = |r: usize, q: usize| {
        hex_word(&word_lanes(
            &(0..4)
                .map(|j| (u(t.rc_full[r][4 * q + j]), 192 - 64 * j))
                .collect::<Vec<_>>(),
        ))
    };
    let pair = |hi: u32, lo: u32| hex_word(&word_lanes(&[(hi, 128), (lo, 0)]));

    // Memory: 8-byte slots (s ‖ s) at SLOTS, partial-round words at XS, outputs at OUT, OUT2.
    let slots = 0x80usize;
    let xs = slots + 256;
    let out = xs + 256;
    let out2 = out + 512;

    let mut y = String::new();
    let _ = writeln!(
        y,
        "            // Full round: (state + rc)^3 lane-wise, then the circulant MDS through unaligned"
    );
    let _ = writeln!(
        y,
        "            // reads of the doubled 8-byte slots. State: four words of 64-bit lanes."
    );
    let _ = writeln!(
        y,
        "            function full(w0, w1, w2, w3, r0, r1, r2, r3) -> o0, o1, o2, o3 {{"
    );
    for q in 0..4 {
        let _ = writeln!(y, "                {{");
        let _ = writeln!(y, "                    let s := add(w{q}, r{q})");
        for j in 0..4 {
            let ext = match j {
                0 => "shr(192, s)".to_string(),
                3 => "and(s, 0xffffffffffffffff)".to_string(),
                _ => format!("and(shr({}, s), 0xffffffffffffffff)", 192 - 64 * j),
            };
            let _ = writeln!(y, "                    let t{j} := {ext}");
        }
        let _ = writeln!(
            y,
            "                    s := or(or(shl(192, mulmod(mulmod(t0, t0, P), t0, P)), shl(128, mulmod(mulmod(t1, t1, P), t1, P))), or(shl(64, mulmod(mulmod(t2, t2, P), t2, P)), mulmod(mulmod(t3, t3, P), t3, P)))"
        );
        let _ = writeln!(y, "                    mstore({:#x}, s)", slots + 32 * q);
        let _ = writeln!(
            y,
            "                    mstore({:#x}, s)",
            slots + 128 + 32 * q
        );
        let _ = writeln!(y, "                }}");
    }
    for q in 0..4 {
        let terms: Vec<String> = (0..W)
            .map(|k| {
                let m = format!("mload({:#x})", slots + 8 * (4 * q + k));
                if c[k] == 1 {
                    m
                } else {
                    format!("mul({}, {m})", c[k])
                }
            })
            .collect();
        let mut acc = terms[0].clone();
        for tm in &terms[1..] {
            acc = format!("add({acc}, {tm})");
        }
        let _ = writeln!(y, "                o{q} := {acc}");
    }
    let _ = writeln!(y, "            }}");

    let _ = writeln!(
        y,
        "            // Partial rounds (sparse form, two 128-bit lanes per word, unreduced) from the state"
    );
    let _ = writeln!(
        y,
        "            // after the initial full rounds; returns the reduced state as four words of 64-bit lanes."
    );
    let _ = writeln!(y, "            function partial(w0, w1, w2, w3) {{");
    let lane = |q: usize, j: usize| match j {
        0 => format!("shr(192, w{q})"),
        3 => format!("and(w{q}, 0xffffffffffffffff)"),
        _ => format!("and(shr({}, w{q}), 0xffffffffffffffff)", 192 - 64 * j),
    };
    for m in 0..8 {
        let (a, b) = (2 * m, 2 * m + 1);
        let _ = writeln!(
            y,
            "                mstore({:#x}, or(shl(128, {}), {}))",
            out + 64 * m,
            lane(a / 4, a % 4),
            lane(b / 4, b % 4)
        );
    }
    // m_i (with first_round_constants folded into a constant): new_i = top(Σ_m x_m·K) + C_i.
    for i in 0..W {
        let mut acc = String::new();
        for m in 0..8 {
            let term = format!(
                "mul(mload({:#x}), {})",
                out + 64 * m,
                pair(u(t.m_i[i][2 * m + 1]), u(t.m_i[i][2 * m]))
            );
            acc = if m == 0 {
                term
            } else {
                format!("add({acc}, {term})")
            };
        }
        let ci: F = (0..W)
            .map(|j| t.m_i[i][j] * t.first_round_constants[j])
            .sum();
        let dst = xs + 32 * (i / 2);
        if i % 2 == 0 {
            let _ = writeln!(
                y,
                "                mstore({dst:#x}, shl(128, add(shr(128, {acc}), {})))",
                u(ci)
            );
        } else {
            let _ = writeln!(
                y,
                "                mstore({dst:#x}, or(mload({dst:#x}), add(shr(128, {acc}), {})))",
                u(ci)
            );
        }
    }
    for r in 0..20 {
        let sfr = &t.sparse_first_row[r];
        let v = &t.v[r];
        let _ = writeln!(y, "                {{ // partial round {r}");
        let _ = writeln!(y, "                    let x0 := mload({xs:#x})");
        let _ = writeln!(y, "                    let s0 := shr(128, x0)");
        if r < 19 {
            let _ = writeln!(
                y,
                "                    s0 := add(mulmod(mulmod(s0, s0, P), s0, P), {})",
                u(t.partial_rc[r])
            );
        } else {
            let _ = writeln!(
                y,
                "                    s0 := mulmod(mulmod(s0, s0, P), s0, P)"
            );
        }
        let _ = writeln!(
            y,
            "                    x0 := or(shl(128, s0), and(x0, 0xffffffffffffffffffffffffffffffff))"
        );
        let mut acc = format!("mul(x0, {})", pair(u(sfr[1]), u(sfr[0])));
        for m in 1..8 {
            acc = format!(
                "add({acc}, mul(mload({:#x}), {}))",
                xs + 32 * m,
                pair(u(sfr[2 * m + 1]), u(sfr[2 * m]))
            );
        }
        let _ = writeln!(y, "                    let n0 := shr(128, {acc})");
        let _ = writeln!(
            y,
            "                    mstore({xs:#x}, or(shl(128, n0), and(add(x0, mul(s0, {})), 0xffffffffffffffffffffffffffffffff)))",
            u(v[0])
        );
        for m in 1..8 {
            let a = xs + 32 * m;
            let _ = writeln!(
                y,
                "                    mstore({a:#x}, add(mload({a:#x}), mul(s0, {})))",
                pair(u(v[2 * m - 1]), u(v[2 * m]))
            );
        }
        let _ = writeln!(y, "                }}");
    }
    let _ = writeln!(y, "            }}");
    let _ = writeln!(
        y,
        "            // The reduced state after the partial rounds, as four words of 64-bit lanes."
    );
    let _ = writeln!(y, "            function after_partial(q) -> o {{");
    let _ = writeln!(y, "                let a := mload(add({xs:#x}, shl(6, q)))");
    let _ = writeln!(
        y,
        "                let b := mload(add({:#x}, shl(6, q)))",
        xs + 32
    );
    let _ = writeln!(
        y,
        "                o := or(or(shl(192, mod(shr(128, a), P)), shl(128, mod(and(a, 0xffffffffffffffffffffffffffffffff), P))), or(shl(64, mod(shr(128, b), P)), mod(and(b, 0xffffffffffffffffffffffffffffffff), P)))"
    );
    let _ = writeln!(y, "            }}");

    let _ = writeln!(
        y,
        "            function permute(w0, w1, w2, w3) -> o0, o1, o2, o3 {{"
    );
    let rc = |r: usize| (0..4).map(|q| lanes64(r, q)).collect::<Vec<_>>().join(", ");
    let _ = writeln!(
        y,
        "                o0, o1, o2, o3 := full(w0, w1, w2, w3, {})",
        rc(0)
    );
    for r in 1..4 {
        let _ = writeln!(
            y,
            "                o0, o1, o2, o3 := full(o0, o1, o2, o3, {})",
            rc(r)
        );
    }
    let _ = writeln!(y, "                partial(o0, o1, o2, o3)");
    let _ = writeln!(
        y,
        "                o0, o1, o2, o3 := full(after_partial(0), after_partial(1), after_partial(2), after_partial(3), {})",
        rc(4)
    );
    for r in 5..8 {
        let _ = writeln!(
            y,
            "                o0, o1, o2, o3 := full(o0, o1, o2, o3, {})",
            rc(r)
        );
    }
    let _ = writeln!(y, "            }}");

    let zeros: String = ZEROS
        .iter()
        .flat_map(|z| z.iter())
        .map(|x| format!("{:08x}", x.as_canonical_u32()))
        .collect();
    let zero_depth = DEPTH;
    let mut s = String::new();
    let _ = write!(
        s,
        r#"// SPDX-License-Identifier: MIT
// GENERATED by `seal-stark gen-sol` (seal_core::evm::poseidon_sol) from Plonky3's KoalaBear Poseidon1-16
// constants (p3-koala-bear 0.9.0-rc.2). Do not edit. Built with the legacy pipeline (foundry.toml).
pragma solidity ^0.8.24;

/// @title Poseidon1-16 over KoalaBear (8 full rounds, 20 partial rounds, x^3), as seal_core::hash.
/// @notice Raw calldata interface (no selector):
///  * 64 bytes (l, r): returns compress(l, r) = permute(l ‖ r)[0..8].
///  * 1088 bytes (leaf, index, siblings[32]): the 32 nodes on the leaf's path to the root of a
///    depth-32 tree (bit i of index: the level-i node is a right child).
///  * 512 bytes (16 words): returns the permutation of the 16 words.
/// Digests are bytes32 of eight 32-bit big-endian limbs (limb 0 in the top bits), each < P;
/// non-canonical inputs revert. See seal_core::evm::poseidon_sol for the layout.
contract Poseidon1KB16 {{
    uint256 internal constant P = 2130706433;

    fallback() external {{
        assembly {{
{y}
            // bytes32 of 8 limbs (< P) -> two words of 64-bit lanes.
            function spread(x) -> hi, lo {{
                // Every lane must be canonical before compression.
                // forge-lint: disable-next-line
                if or(or(or(iszero(lt(shr(224, x), P)), iszero(lt(and(shr(192, x), 0xffffffff), P))), or(iszero(lt(and(shr(160, x), 0xffffffff), P)), iszero(lt(and(shr(128, x), 0xffffffff), P)))), or(or(iszero(lt(and(shr(96, x), 0xffffffff), P)), iszero(lt(and(shr(64, x), 0xffffffff), P))), or(iszero(lt(and(shr(32, x), 0xffffffff), P)), iszero(lt(and(x, 0xffffffff), P))))) {{ revert(0, 0) }}
                hi := or(or(shl(192, shr(224, x)), shl(128, and(shr(192, x), 0xffffffff))), or(shl(64, and(shr(160, x), 0xffffffff)), and(shr(128, x), 0xffffffff)))
                lo := or(or(shl(192, and(shr(96, x), 0xffffffff)), shl(128, and(shr(64, x), 0xffffffff))), or(shl(64, and(shr(32, x), 0xffffffff)), and(x, 0xffffffff)))
            }}
            // Two words of 64-bit lanes (unreduced) -> bytes32 of 8 canonical limbs.
            function gather(hi, lo) -> x {{
                x := or(or(shl(224, mod(shr(192, hi), P)), shl(192, mod(and(shr(128, hi), 0xffffffffffffffff), P))), or(shl(160, mod(and(shr(64, hi), 0xffffffffffffffff), P)), shl(128, mod(and(hi, 0xffffffffffffffff), P))))
                x := or(x, or(or(shl(96, mod(shr(192, lo), P)), shl(64, mod(and(shr(128, lo), 0xffffffffffffffff), P))), or(shl(32, mod(and(shr(64, lo), 0xffffffffffffffff), P)), mod(and(lo, 0xffffffffffffffff), P))))
            }}
            function compress(l, r) -> h {{
                let w0, w1 := spread(l)
                let w2, w3 := spread(r)
                let o0, o1, o2, o3 := permute(w0, w1, w2, w3)
                h := gather(o0, o1)
            }}

            switch calldatasize()
            case 64 {{
                mstore(0, compress(calldataload(0), calldataload(32)))
                return(0, 32)
            }}
            case 1088 {{
                // path(leaf, index, siblings[32]) -> nodes[32]: nodes[i] is the level-(i + 1) node
                // above the leaf; bit i of index says whether the level-i node is a right child.
                let h := calldataload(0)
                let idx := calldataload(32)
                for {{ let i := 0 }} lt(i, 32) {{ i := add(i, 1) }} {{
                    let s := calldataload(add(64, shl(5, i)))
                    switch and(shr(i, idx), 1)
                    case 0 {{ h := compress(h, s) }}
                    default {{ h := compress(s, h) }}
                    mstore(add({out2:#x}, shl(5, i)), h)
                }}
                return({out2:#x}, 1024)
            }}
            case 512 {{
                for {{ let i := 0 }} lt(i, 16) {{ i := add(i, 1) }} {{
                    // Reject the whole permutation if any of its sixteen inputs is noncanonical.
                    // forge-lint: disable-next-line
                    if iszero(lt(calldataload(shl(5, i)), P)) {{ revert(0, 0) }}
                }}
                let w0 := or(or(shl(192, calldataload(0)), shl(128, calldataload(32))), or(shl(64, calldataload(64)), calldataload(96)))
                let w1 := or(or(shl(192, calldataload(128)), shl(128, calldataload(160))), or(shl(64, calldataload(192)), calldataload(224)))
                let w2 := or(or(shl(192, calldataload(256)), shl(128, calldataload(288))), or(shl(64, calldataload(320)), calldataload(352)))
                let w3 := or(or(shl(192, calldataload(384)), shl(128, calldataload(416))), or(shl(64, calldataload(448)), calldataload(480)))
                let o0, o1, o2, o3 := permute(w0, w1, w2, w3)
                let ws := 0
                for {{ let q := 0 }} lt(q, 4) {{ q := add(q, 1) }} {{
                    switch q
                    case 0 {{ ws := o0 }}
                    case 1 {{ ws := o1 }}
                    case 2 {{ ws := o2 }}
                    default {{ ws := o3 }}
                    for {{ let j := 0 }} lt(j, 4) {{ j := add(j, 1) }} {{
                        mstore(add({out:#x}, shl(5, add(shl(2, q), j))), mod(and(shr(sub(192, shl(6, j)), ws), 0xffffffffffffffff), P))
                    }}
                }}
                return({out:#x}, 512)
            }}
            default {{ revert(0, 0) }}
        }}
    }}
}}

"#
    );
    let mut zeros_source = String::new();
    let _ = write!(
        zeros_source,
        r#"// SPDX-License-Identifier: MIT
// GENERATED by `seal-stark gen-sol` (seal_core::evm::poseidon_sol) from seal_core::hash::ZEROS. Do not edit.
pragma solidity ^0.8.24;

/// @title Roots of empty subtrees: zero(0) = 0 (an empty leaf), zero(l + 1) = compress(zero(l), zero(l)).
library Poseidon1Zeros {{
    uint256 internal constant DEPTH = {zero_depth};
    bytes internal constant ZEROS = hex"{zeros}";

    function zero(uint256 level) internal pure returns (bytes32 z) {{
        bytes memory zs = ZEROS;
        require(level <= DEPTH);
        assembly ("memory-safe") {{
            z := mload(add(add(zs, 32), shl(5, level)))
        }}
    }}
}}
"#
    );
    PoseidonSol {
        source: s,
        zeros_source,
        data_bytes: 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use p3_field::PrimeCharacteristicRing;

    #[test]
    fn mds_is_circulant_and_small() {
        let _ = circulant(&Tables::new());
        let g = generate();
        assert!(g.source.len() > 1000);
        let _ = F::ZERO;
    }
}
