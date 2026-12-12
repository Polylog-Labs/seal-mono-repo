            // ---------------------------------------------------------------- failures (shared fragment, templates/field.yul)
            function fail(code) {
                mstore(0, shl(224, ERR_SELECTOR))
                mstore(4, code)
                revert(0, 36)
            }

            // ---------------------------------------------------------------- bytes
            function bswap32(x) -> y {
                y := or(or(shl(24, and(x, 0xff)), shl(8, and(x, 0xff00))), or(and(shr(8, x), 0xff00), shr(24, x)))
            }
            // Byte-swap every 32-bit lane of a word.
            function bswapw(x) -> y {
                y := or(
                    shl(8, and(x, 0x00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff)),
                    and(shr(8, x), 0x00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff)
                )
                y := or(
                    shl(16, and(y, 0x0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff)),
                    and(shr(16, y), 0x0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff)
                )
            }
            // Raw little-endian u32 at calldata offset o.
            function rd32(o) -> v {
                v := bswap32(shr(224, calldataload(o)))
            }
            // u32 from the big-endian constant tables.
            function tab(off, i) -> v {
                v := shr(224, mload(add(add(M_DATA, off), shl(2, i))))
            }

            // ---------------------------------------------------------------- base field
            function finv(x) -> y {
                if iszero(x) { fail(10) }
                y := 1
                let e := sub(P, 2)
                for { } e { } {
                    if and(e, 1) { y := mulmod(y, x, P) }
                    x := mulmod(x, x, P)
                    e := shr(1, e)
                }
            }

            // ---------------------------------------------------------------- extension field
            // Lane masks/constants (51-bit lanes at 0, 51, 102, 153, 204).
            // L1  = 1 in every lane;  PL = P in every lane;  K32 = 2^32 - P in every lane.
            function ef_red(s) -> r {
                // lanes < 2P -> canonical
                let m := and(shr(32, add(s, EF_K32)), EF_L1)
                r := sub(s, mul(m, P))
            }
            function ef_add(a, b) -> r {
                r := ef_red(add(a, b))
            }
            function ef_sub(a, b) -> r {
                r := ef_red(add(a, sub(EF_PL, b)))
            }
            function ef_addb(a, c) -> r {
                r := ef_red(add(a, c))
            }
            function ef_subb(a, c) -> r {
                r := ef_red(add(a, sub(P, c)))
            }
            function ef_mulb(a, c) -> r {
                r := mulmod(and(a, 0x7ffffffffffff), c, P)
                r := or(r, shl(51, mulmod(and(shr(51, a), 0x7ffffffffffff), c, P)))
                r := or(r, shl(102, mulmod(and(shr(102, a), 0x7ffffffffffff), c, P)))
                r := or(r, shl(153, mulmod(and(shr(153, a), 0x7ffffffffffff), c, P)))
                r := or(r, shl(204, mulmod(shr(204, a), c, P)))
            }
            // Lanes < 2^51 -> canonical.
            function ef_red_wide(s) -> r {
                r := mod(and(s, 0x7ffffffffffff), P)
                r := or(r, shl(51, mod(and(shr(51, s), 0x7ffffffffffff), P)))
                r := or(r, shl(102, mod(and(shr(102, s), 0x7ffffffffffff), P)))
                r := or(r, shl(153, mod(and(shr(153, s), 0x7ffffffffffff), P)))
                r := or(r, shl(204, mod(shr(204, s), P)))
            }
{{EF_MUL}}
            // a^2 with 15 products: d_k as in ef_mul, cross terms doubled.
            function ef_sqr(a) -> r {
                let a0 := and(a, 0x7ffffffffffff)
                let a1 := and(shr(51, a), 0x7ffffffffffff)
                let a2 := and(shr(102, a), 0x7ffffffffffff)
                let a3 := and(shr(153, a), 0x7ffffffffffff)
                let a4 := shr(204, a)
                let d8 := mul(a4, a4)
                let d7 := shl(1, mul(a3, a4))
                let d6 := add(shl(1, mul(a2, a4)), mul(a3, a3))
                let d5 := shl(1, add(mul(a1, a4), mul(a2, a3)))
                // d4 <= 5P^2, d5 <= 4P^2, d6 <= 3P^2: every subtracted term < EF_OFF.
                r := shl(204, mod(add(add(shl(1, add(mul(a0, a4), mul(a1, a3))), mul(a2, a2)), sub(EF_OFF, d7)), P))
                r := or(r, shl(153, mod(add(add(shl(1, add(mul(a0, a3), mul(a1, a2))), d8), sub(EF_OFF, d6)), P)))
                r := or(r, shl(102, mod(add(add(add(shl(1, mul(a0, a2)), mul(a1, a1)), add(d7, d8)), sub(EF_OFF, d5)), P)))
                r := or(r, shl(51, mod(add(shl(1, mul(a0, a1)), d6), P)))
                r := or(r, mod(add(add(mul(a0, a0), d5), sub(EF_OFF, d8)), P))
            }
            function ef_cube(a) -> r {
                r := ef_mul(ef_sqr(a), a)
            }
            // a·X.
            function ef_mulx(a) -> r {
                let a4 := shr(204, a)
                r := or(shl(51, and(a, EF_M204)), a4)
                r := ef_sub(r, shl(102, a4))
            }
            // Frobenius a -> a^p: a0 + Σ_{i=1..4} a_i·FROB[i-1].
            function ef_frob(a) -> r {
                let v := and(shr(51, a), 0x7ffffffffffff)
                let A := add(and(a, 0x7ffffffffffff), mul(v, FROB_A1))
                let B := mul(v, FROB_B1)
                v := and(shr(102, a), 0x7ffffffffffff)
                A := add(A, mul(v, FROB_A2))
                B := add(B, mul(v, FROB_B2))
                v := and(shr(153, a), 0x7ffffffffffff)
                A := add(A, mul(v, FROB_A3))
                B := add(B, mul(v, FROB_B3))
                v := shr(204, a)
                A := add(A, mul(v, FROB_A4))
                B := add(B, mul(v, FROB_B4))
                r := wide_red(A, B)
            }
            // a^{-1} = r / N(a), r = φ(a)φ²(a)φ³(a)φ⁴(a), N(a) = a·r in the base field.
            function ef_inv(a) -> r {
                let t := ef_frob(a)
                let s := ef_mul(t, ef_frob(t))
                r := ef_mul(s, ef_frob(ef_frob(s)))
                let n := and(ef_mul(a, r), 0x7ffffffffffff)
                r := ef_mulb(r, finv(n))
            }
            // ---------------------------------------------------------------- calldata decoding
            // Montgomery little-endian extension element at calldata o -> canonical packed.
            function rd_ef(o) -> e {
                let w := bswapw(calldataload(o))
                e := mulmod(shr(224, w), RINV, P)
                e := or(e, shl(51, mulmod(and(shr(192, w), 0xffffffff), RINV, P)))
                e := or(e, shl(102, mulmod(and(shr(160, w), 0xffffffff), RINV, P)))
                e := or(e, shl(153, mulmod(and(shr(128, w), 0xffffffff), RINV, P)))
                e := or(e, shl(204, mulmod(and(shr(96, w), 0xffffffff), RINV, P)))
            }
            // Every u32 in calldata [o, o + n) must be < P (n a multiple of 4).
            function check_canon(o, n) {
                let end := add(o, n)
                for { } iszero(gt(add(o, 32), end)) { o := add(o, 32) } {
                    let w := bswapw(calldataload(o))
                    let lo := and(w, 0x00000000ffffffff00000000ffffffff00000000ffffffff00000000ffffffff)
                    let hi := and(shr(32, w), 0x00000000ffffffff00000000ffffffff00000000ffffffff00000000ffffffff)
                    // (2^32 - P) added to every 64-bit lane carries into bit 32 iff the lane >= P.
                    let k := 0x0000000080ffffff0000000080ffffff0000000080ffffff0000000080ffffff
                    if and(or(add(lo, k), add(hi, k)), 0x0000000100000000000000010000000000000001000000000000000100000000) { fail(2) }
                }
                for { } lt(o, end) { o := add(o, 4) } {
                    if iszero(lt(rd32(o), P)) { fail(2) }
                }
            }
            // Lazy accumulators of Montgomery words -> canonical packed EF (× R^{-1}).
            function lazy_to_ef(A, B) -> e {
                e := mulmod(and(A, 0x1fffffffffffffffffffff), RINV, P)
                e := or(e, shl(51, mulmod(and(shr(85, A), 0x1fffffffffffffffffffff), RINV, P)))
                e := or(e, shl(102, mulmod(shr(170, A), RINV, P)))
                e := or(e, shl(153, mulmod(and(B, 0x1fffffffffffffffffffff), RINV, P)))
                e := or(e, shl(204, mulmod(shr(85, B), RINV, P)))
            }
            // Wide form (two words) of packed e at p.
            function store_wide(p, e) {
                mstore(p, or(or(and(e, 0x7ffffffffffff), shl(85, and(shr(51, e), 0x7ffffffffffff))), shl(170, and(shr(102, e), 0x7ffffffffffff))))
                mstore(add(p, 32), or(and(shr(153, e), 0x7ffffffffffff), shl(85, shr(204, e))))
            }
            // (A, B) + a·c, c given by its wide forms at wp (lazy: lanes grow by < 2^65).
            function macw(a, wp, A0, B0) -> A, B {
                let v := and(a, 0x7ffffffffffff)
                A := add(A0, mul(v, mload(wp)))
                B := add(B0, mul(v, mload(add(wp, 32))))
                v := and(shr(51, a), 0x7ffffffffffff)
                A := add(A, mul(v, mload(add(wp, 64))))
                B := add(B, mul(v, mload(add(wp, 96))))
                v := and(shr(102, a), 0x7ffffffffffff)
                A := add(A, mul(v, mload(add(wp, 128))))
                B := add(B, mul(v, mload(add(wp, 160))))
                v := and(shr(153, a), 0x7ffffffffffff)
                A := add(A, mul(v, mload(add(wp, 192))))
                B := add(B, mul(v, mload(add(wp, 224))))
                v := shr(204, a)
                A := add(A, mul(v, mload(add(wp, 256))))
                B := add(B, mul(v, mload(add(wp, 288))))
            }
            // (A, B) + Σ_{j<8} c_j·x_j: c_j the big-endian u32 at memory cp + 4j, x_j wide at vp + 64j.
            function mac8(cp, vp, A0, B0) -> A, B {
                let cw := mload(cp)
                let c := shr(224, cw)
                A := add(A0, mul(c, mload(vp)))
                B := add(B0, mul(c, mload(add(vp, 32))))
                c := and(shr(192, cw), 0xffffffff)
                A := add(A, mul(c, mload(add(vp, 64))))
                B := add(B, mul(c, mload(add(vp, 96))))
                c := and(shr(160, cw), 0xffffffff)
                A := add(A, mul(c, mload(add(vp, 128))))
                B := add(B, mul(c, mload(add(vp, 160))))
                c := and(shr(128, cw), 0xffffffff)
                A := add(A, mul(c, mload(add(vp, 192))))
                B := add(B, mul(c, mload(add(vp, 224))))
                c := and(shr(96, cw), 0xffffffff)
                A := add(A, mul(c, mload(add(vp, 256))))
                B := add(B, mul(c, mload(add(vp, 288))))
                c := and(shr(64, cw), 0xffffffff)
                A := add(A, mul(c, mload(add(vp, 320))))
                B := add(B, mul(c, mload(add(vp, 352))))
                c := and(shr(32, cw), 0xffffffff)
                A := add(A, mul(c, mload(add(vp, 384))))
                B := add(B, mul(c, mload(add(vp, 416))))
                c := and(cw, 0xffffffff)
                A := add(A, mul(c, mload(add(vp, 448))))
                B := add(B, mul(c, mload(add(vp, 480))))
            }
            // Partial rounds through their affine maps over the variables x_0..x_15 (state in
            // M_ST) and the partial posts (see seal_core::evm::structured::partial_affine).
            // a·c for c given by its wide forms (c·X^i, i < 5) at wp; a packed canonical.
            function mulw(a, wp) -> r {
                let v := and(a, 0x7ffffffffffff)
                let A := mul(v, mload(wp))
                let B := mul(v, mload(add(wp, 32)))
                v := and(shr(51, a), 0x7ffffffffffff)
                A := add(A, mul(v, mload(add(wp, 64))))
                B := add(B, mul(v, mload(add(wp, 96))))
                v := and(shr(102, a), 0x7ffffffffffff)
                A := add(A, mul(v, mload(add(wp, 128))))
                B := add(B, mul(v, mload(add(wp, 160))))
                v := and(shr(153, a), 0x7ffffffffffff)
                A := add(A, mul(v, mload(add(wp, 192))))
                B := add(B, mul(v, mload(add(wp, 224))))
                v := shr(204, a)
                A := add(A, mul(v, mload(add(wp, 256))))
                B := add(B, mul(v, mload(add(wp, 288))))
                r := wide_red(A, B)
            }
            // Σ_{t<n} α^t·v_t (Horner, from the top) for extension values at calldata o + 20t,
            // kept in Montgomery form (canonical: checked by decode_opened).
            // Accumulates Σ_t v_(t,c)·w_t into the pair (A_c, B_c) at M_CU + 64c, c < 5, for n extension
            // values at calldata o + 20t (raw Montgomery lanes) and wide weights from wp.
            // Stores the wide forms of x·α^i, i < n, from dst on (2 words each), x given wide;
            // returns x·α^n. Lanes are reduced at every step.
            function ladder(A, B, dst, n, mw) -> A2, B2 {
                for { let end := add(dst, shl(6, n)) } lt(dst, end) { dst := add(dst, 64) } {
                    mstore(dst, A)
                    mstore(add(dst, 32), B)
                    let v := and(A, 0x1fffffffffffffffffffff)
                    let X := mul(v, mload(mw))
                    let Y := mul(v, mload(add(mw, 32)))
                    v := and(shr(85, A), 0x1fffffffffffffffffffff)
                    X := add(X, mul(v, mload(add(mw, 64))))
                    Y := add(Y, mul(v, mload(add(mw, 96))))
                    v := shr(170, A)
                    X := add(X, mul(v, mload(add(mw, 128))))
                    Y := add(Y, mul(v, mload(add(mw, 160))))
                    v := and(B, 0x1fffffffffffffffffffff)
                    X := add(X, mul(v, mload(add(mw, 192))))
                    Y := add(Y, mul(v, mload(add(mw, 224))))
                    v := shr(85, B)
                    X := add(X, mul(v, mload(add(mw, 256))))
                    Y := add(Y, mul(v, mload(add(mw, 288))))
                    A := or(or(mod(and(X, 0x1fffffffffffffffffffff), P), shl(85, mod(and(shr(85, X), 0x1fffffffffffffffffffff), P))), shl(170, mod(shr(170, X), P)))
                    B := or(mod(and(Y, 0x1fffffffffffffffffffff), P), shl(85, mod(shr(85, Y), P)))
                }
                A2 := A
                B2 := B
            }
            function w2p(A, B) -> e {
                e := or(or(and(A, 0x1fffffffffffffffffffff), shl(51, and(shr(85, A), 0x1fffffffffffffffffffff))), shl(102, shr(170, A)))
                e := or(e, or(shl(153, and(B, 0x1fffffffffffffffffffff)), shl(204, shr(85, B))))
            }

            // Wide form of e·X^i, i < 5, at p (10 words): A = c0 | c1 << 85 | c2 << 170, B = c3 | c4 << 85,
            // by the rotation X·(m0..m4) = (m4, m0, m1 - m4, m2, m3), unrolled:
            //   e·X^0 = (l0, l1, l2, l3, l4)            e·X^1 = (l4, l0, l1 - l4, l2, l3)
            //   e·X^2 = (l3, l4, l0 - l3, l1 - l4, l2)  e·X^3 = (l2, l3, l4 - l2, l0 - l3, l1 - l4)
            //   e·X^4 = (l1 - l4, l2, l3 - l1 + l4, l4 - l2, l0 - l3)
            // Differences are offset by P, so every lane is below 3P (as for the canonical lanes, the
            // consumers' products stay far below 2^85).
            function store_wide5(p, e) {
                let l0 := and(e, 0x7ffffffffffff)
                let l1 := and(shr(51, e), 0x7ffffffffffff)
                let l2 := and(shr(102, e), 0x7ffffffffffff)
                let l3 := and(shr(153, e), 0x7ffffffffffff)
                let l4 := shr(204, e)
                let m14 := sub(add(l1, P), l4)
                let m03 := sub(add(l0, P), l3)
                let m42 := sub(add(l4, P), l2)
                mstore(p, or(or(l0, shl(85, l1)), shl(170, l2)))
                mstore(add(p, 32), or(l3, shl(85, l4)))
                mstore(add(p, 64), or(or(l4, shl(85, l0)), shl(170, m14)))
                mstore(add(p, 96), or(l2, shl(85, l3)))
                mstore(add(p, 128), or(or(l3, shl(85, l4)), shl(170, m03)))
                mstore(add(p, 160), or(m14, shl(85, l2)))
                mstore(add(p, 192), or(or(l2, shl(85, l3)), shl(170, m42)))
                mstore(add(p, 224), or(m03, shl(85, m14)))
                mstore(add(p, 256), or(or(m14, shl(85, l2)), shl(170, sub(add(add(l3, l4), P), l1))))
                mstore(add(p, 288), or(m42, shl(85, m03)))
            }
            function wide_red(A, B) -> r {
                r := mod(and(A, 0x1fffffffffffffffffffff), P)
                r := or(r, shl(51, mod(and(shr(85, A), 0x1fffffffffffffffffffff), P)))
                r := or(r, shl(102, mod(shr(170, A), P)))
                r := or(r, shl(153, mod(and(B, 0x1fffffffffffffffffffff), P)))
                r := or(r, shl(204, mod(shr(85, B), P)))
            }
