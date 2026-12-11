            // One radix-2 step (times 2): (a + b) + β·(a - b)/x for the pair (a at x, b at -x),
            // a and b packed canonical, accumulated lazily.
            function fold2(a, b, u, wp) -> r {
                let A := 0
                let B := 0
                let x := 0
                let y := 0
                let v := 0
                x := and(a, 0x7ffffffffffff)
                y := and(b, 0x7ffffffffffff)
                A := add(A, add(x, y))
                v := mulmod(add(x, sub(P, y)), u, P)
                A := add(A, mul(v, mload(add(wp, 0))))
                B := add(B, mul(v, mload(add(wp, 32))))
                x := and(shr(51, a), 0x7ffffffffffff)
                y := and(shr(51, b), 0x7ffffffffffff)
                A := add(A, shl(85, add(x, y)))
                v := mulmod(add(x, sub(P, y)), u, P)
                A := add(A, mul(v, mload(add(wp, 64))))
                B := add(B, mul(v, mload(add(wp, 96))))
                x := and(shr(102, a), 0x7ffffffffffff)
                y := and(shr(102, b), 0x7ffffffffffff)
                A := add(A, shl(170, add(x, y)))
                v := mulmod(add(x, sub(P, y)), u, P)
                A := add(A, mul(v, mload(add(wp, 128))))
                B := add(B, mul(v, mload(add(wp, 160))))
                x := and(shr(153, a), 0x7ffffffffffff)
                y := and(shr(153, b), 0x7ffffffffffff)
                B := add(B, add(x, y))
                v := mulmod(add(x, sub(P, y)), u, P)
                A := add(A, mul(v, mload(add(wp, 192))))
                B := add(B, mul(v, mload(add(wp, 224))))
                x := shr(204, a)
                y := shr(204, b)
                B := add(B, shl(85, add(x, y)))
                v := mulmod(add(x, sub(P, y)), u, P)
                A := add(A, mul(v, mload(add(wp, 256))))
                B := add(B, mul(v, mload(add(wp, 288))))
                r := wide_red(A, B)
            }
            // Packed extension element from five raw little-endian u32 at calldata o, reduced mod P.
            function rd_raw(o) -> e {
                let w := bswapw(calldataload(o))
                e := or(or(shr(224, w), shl(51, and(shr(192, w), 0xffffffff))), shl(102, and(shr(160, w), 0xffffffff)))
                e := or(e, or(shl(153, and(shr(128, w), 0xffffffff)), shl(204, and(shr(96, w), 0xffffffff))))
                e := ef_red(e)
            }
            // Packed e -> five little-endian u32 at ptr (20 bytes; 12 more bytes are clobbered).
            function wr_le(ptr, e) {
                let w := or(or(shl(224, and(e, 0x7ffffffffffff)), shl(192, and(shr(51, e), 0x7ffffffffffff))), shl(160, and(shr(102, e), 0x7ffffffffffff)))
                w := or(w, or(shl(128, and(shr(153, e), 0x7ffffffffffff)), shl(96, shr(204, e))))
                mstore(ptr, bswapw(w))
            }
            // fold2 on the raw (Montgomery LE, possibly non-canonical) pair at memory pa, pa + 20:
            // (a + b) + β·(a - b)·u, accumulated lazily from the raw lanes.
            function fold2_raw(pa, u, wp) -> r {
                let wa := bswapw(mload(pa))
                let wb := bswapw(mload(add(pa, 20)))
                let A := 0
                let B := 0
                let x := 0
                let y := 0
                let v := 0
                x := shr(224, wa)
                y := shr(224, wb)
                A := add(A, add(x, y))
                v := mulmod(add(x, sub(P3, y)), u, P)
                A := add(A, mul(v, mload(add(wp, 0))))
                B := add(B, mul(v, mload(add(wp, 32))))
                x := and(shr(192, wa), 0xffffffff)
                y := and(shr(192, wb), 0xffffffff)
                A := add(A, shl(85, add(x, y)))
                v := mulmod(add(x, sub(P3, y)), u, P)
                A := add(A, mul(v, mload(add(wp, 64))))
                B := add(B, mul(v, mload(add(wp, 96))))
                x := and(shr(160, wa), 0xffffffff)
                y := and(shr(160, wb), 0xffffffff)
                A := add(A, shl(170, add(x, y)))
                v := mulmod(add(x, sub(P3, y)), u, P)
                A := add(A, mul(v, mload(add(wp, 128))))
                B := add(B, mul(v, mload(add(wp, 160))))
                x := and(shr(128, wa), 0xffffffff)
                y := and(shr(128, wb), 0xffffffff)
                B := add(B, add(x, y))
                v := mulmod(add(x, sub(P3, y)), u, P)
                A := add(A, mul(v, mload(add(wp, 192))))
                B := add(B, mul(v, mload(add(wp, 224))))
                x := and(shr(96, wa), 0xffffffff)
                y := and(shr(96, wb), 0xffffffff)
                B := add(B, shl(85, add(x, y)))
                v := mulmod(add(x, sub(P3, y)), u, P)
                A := add(A, mul(v, mload(add(wp, 256))))
                B := add(B, mul(v, mload(add(wp, 288))))
                r := wide_red(A, B)
            }
            // Arity-8 fold of the group in the leaf preimage at M_FL; t = s^{-1}; wide β-powers at wp.
            // Level-1 points are s·ω8^{rev3(2i)}: inverses t·ω8^{-[0, 2, 1, 3]}.
            function fold8(t, wp) -> r {
                let a0 := fold2_raw(M_FL, t, wp)
                let a1 := fold2_raw(add(M_FL, 40), mulmod(t, tab(D_TW8I, 2), P), wp)
                let a2 := fold2_raw(add(M_FL, 80), mulmod(t, tab(D_TW8I, 1), P), wp)
                let a3 := fold2_raw(add(M_FL, 120), mulmod(t, tab(D_TW8I, 3), P), wp)
                let t2 := mulmod(t, t, P)
                a0 := fold2(a0, a1, t2, add(wp, 320))
                a2 := fold2(a2, a3, mulmod(t2, tab(D_TW8I, 2), P), add(wp, 320))
                r := ef_mulb(fold2(a0, a2, mulmod(t2, t2, P), add(wp, 640)), INV8)
            }
            function to_monty(e) -> r {
                r := mulmod(and(e, 0x7ffffffffffff), R_MONTY, P)
                r := or(r, shl(51, mulmod(and(shr(51, e), 0x7ffffffffffff), R_MONTY, P)))
                r := or(r, shl(102, mulmod(and(shr(102, e), 0x7ffffffffffff), R_MONTY, P)))
                r := or(r, shl(153, mulmod(and(shr(153, e), 0x7ffffffffffff), R_MONTY, P)))
                r := or(r, shl(204, mulmod(shr(204, e), R_MONTY, P)))
            }

