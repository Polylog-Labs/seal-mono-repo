            // Mirror of seal_air::constraints::blake3 in the same assertion order.
            // A field element occupies a word. All addresses here point into M_LOC or M_NXT.
            function ptr(base, i) -> p { p := add(base, shl(5, i)) }
            function word(base, i) -> v { v := mload(ptr(base, i)) }
            function selector(i) -> s { s := word(M_PER, add(NUM_STATEMENT_PERIODIC, i)) }
            function gate(s) { mstore(M_GATE, s) }
            function check(c) { push(ef_mul(mload(M_GATE), c)) }
            function eqv(a, b) { check(ef_sub(a, b)) }
            // Sixteen Boolean equations have the same gate. Accumulate them
            // against −α^15, …, −1 in the same wide lanes as the generated
            // statement program, reducing once before multiplying by the gate.
            function bools(p, n) {
                for { let end := ptr(p, n) } lt(p, end) { } {
                    let A := 0
                    let B := 0
                    for { let k := 16 } k { p := add(p, 32) } {
                        k := sub(k, 1)
                        let x := mload(p)
                        let bit := ef_sub(ef_sqr(x), x)
                        A, B := macw(bit, add(M_NAW, mul(320, k)), A, B)
                    }
                    let prev := mulw(mload(M_ACC), add(M_NAW, 5120))
                    mstore(M_ACC, ef_sub(0, ef_add(prev, ef_mul(mload(M_GATE), wide_red(A, B)))))
                }
            }
            // Bit packing is linear even away from the trace. The sum in each lane is
            // below 2^47, so one reduction after sixteen shifts is sufficient.
            function pack16(p) -> x {
                for { let i := 0 } lt(i, 16) { i := add(i, 1) } {
                    x := add(x, shl(i, word(p, i)))
                }
                x := ef_red_wide(x)
            }
            function xor16(p, q, start, shift) -> x {
                for { let i := 0 } lt(i, 16) { i := add(i, 1) } {
                    let j := add(start, i)
                    let a := word(p, j)
                    let b := word(q, and(sub(j, shift), 31))
                    let product := ef_mul(a, b)
                    // Add 2P in each lane to avoid borrowing in a + b − 2ab.
                    // With 16 powers of two, each lane stays below 2^49.
                    let pair := sub(add(add(a, b), shl(1, EF_PL)), shl(1, product))
                    x := add(x, shl(i, pair))
                }
                x := ef_red_wide(x)
            }
            // Four 32-bit addresses, for a, b, c and d in one column or diagonal.
            function quarter(base, j, r) -> q {
                q := ptr(base, mul(2, j))
                q := or(q, shl(32, ptr(base, add(8, mul(32, and(add(j, r), 3))))))
                q := or(q, shl(64, ptr(base, add(136, mul(2, and(add(j, mul(2, r)), 3))))))
                q := or(q, shl(96, ptr(base, add(144, mul(32, and(add(j, mul(3, r)), 3))))))
            }
            function lane(q, n) -> p { p := and(shr(shl(5, n), q), 0xffffffff) }
            function carry(x, radix, three) {
                let c := ef_mul(x, ef_addb(x, radix))
                if three { c := ef_mul(c, ef_addb(x, add(radix, radix))) }
                check(c)
            }
            function diff16(dst, src, bits, mword, k) -> v {
                v := ef_sub(ef_sub(word(dst, k), word(src, k)), pack16(ptr(bits, mul(16, k))))
                if mword { v := ef_sub(v, word(mword, k)) }
            }
            function addition(dst, src, bits, mword) {
                let lo := diff16(dst, src, bits, mword, 0)
                let hi := diff16(dst, src, bits, mword, 1)
                carry(ef_add(lo, ef_mulb(hi, 65536)), mod(0x100000000, P), mword)
                carry(lo, 65536, mword)
            }
            function rotation(dst, src, rotated, r) {
                bools(rotated, 32)
                eqv(word(dst, 0), xor16(src, rotated, 0, r))
                eqv(word(dst, 1), xor16(src, rotated, 16, r))
            }
            function halfG(src, dst, mword, r, s) {
                addition(lane(dst, 0), lane(src, 0), lane(src, 1), mword)
                rotation(lane(dst, 0), lane(src, 3), lane(dst, 3), r)
                addition(lane(dst, 2), lane(src, 2), lane(dst, 3), 0)
                rotation(lane(dst, 2), lane(src, 1), lane(dst, 1), s)
            }
            function initG(q, j) {
                gate(selector(0))
                let iv := tab(D_IV, j)
                for { let k := 0 } lt(k, 2) { k := add(k, 1) } {
                    let value := and(shr(mul(16, k), iv), 0xffff)
                    eqv(word(lane(q, 0), k), value)
                    eqv(word(lane(q, 2), k), value)
                }
                let b := tab(D_IV, add(j, 4))
                let d := tab(D_IV, add(j, 8))
                for { let k := 0 } lt(k, 32) { k := add(k, 1) } {
                    eqv(word(lane(q, 1), k), and(shr(k, b), 1))
                    eqv(word(lane(q, 3), k), and(shr(k, d), 1))
                }
            }
            function rootWord(i, a, b, k) {
                let out := word(M_LOC, i)
                eqv(out, xor16(a, b, mul(16, k), 0))
                eqv(word(M_NXT, i), out)
            }
            function rootG(q, j) {
                gate(selector(5))
                let a := ptr(M_NXT, add(B3_STATE, mul(32, j)))
                let c := ptr(a, 128)
                bools(a, 32)
                bools(c, 32)
                for { let k := 0 } lt(k, 2) { k := add(k, 1) } {
                    eqv(word(lane(q, 0), k), pack16(ptr(a, mul(16, k))))
                    eqv(word(lane(q, 2), k), pack16(ptr(c, mul(16, k))))
                    let i := add(B3_OUT, add(mul(2, j), k))
                    rootWord(i, a, c, k)
                    rootWord(add(i, 8), lane(q, 1), lane(q, 3), k)
                }
            }
            function blake3_constraints() {
                gate(ef_sub(1, selector(8)))
                for { let i := 0 } lt(i, 32) { i := add(i, 1) } { eqv(word(M_LOC, i), word(M_NXT, i)) }
                for { let i := B3_WIDTH } lt(i, TRACE_WIDTH) { i := add(i, 1) } { eqv(word(M_LOC, i), word(M_NXT, i)) }
                gate(ef_add(selector(6), selector(7)))
                for { let i := B3_OUT } lt(i, add(B3_OUT, 16)) { i := add(i, 1) } { eqv(word(M_LOC, i), word(M_NXT, i)) }
                let hold := ef_add(ef_add(selector(1), selector(2)), selector(3))
                for { let i := 0 } lt(i, 32) { i := add(i, 1) } {
                    let w := word(M_LOC, i)
                    let sched := word(M_LOC, add(32, i))
                    let next := word(M_NXT, add(32, i))
                    gate(selector(0))
                    eqv(sched, w)
                    gate(hold)
                    eqv(next, sched)
                    gate(selector(4))
                    let j := add(mul(2, tab(D_PERMUTE, shr(1, i))), and(i, 1))
                    eqv(next, word(M_LOC, add(32, j)))
                    gate(selector(add(7, shr(4, i))))
                    let p := ptr(M_LOC, add(B3_STATE, shl(4, and(i, 15))))
                    bools(p, 16)
                    eqv(w, pack16(p))
                }
                for { let j := 0 } lt(j, 4) { j := add(j, 1) } {
                    let q := quarter(ptr(M_LOC, B3_STATE), j, 0)
                    let next := ptr(M_NXT, B3_STATE)
                    initG(q, j)
                    rootG(q, j)
                    let mword := ptr(M_LOC, add(32, mul(4, j)))
                    gate(selector(1))
                    halfG(q, quarter(next, j, 0), mword, 16, 12)
                    gate(selector(2))
                    halfG(q, quarter(next, j, 3), add(mword, 64), 8, 7)
                    gate(selector(3))
                    halfG(q, quarter(next, j, 0), add(mword, 512), 16, 12)
                    gate(selector(4))
                    halfG(q, quarter(next, j, 1), add(mword, 576), 8, 7)
                }
            }
