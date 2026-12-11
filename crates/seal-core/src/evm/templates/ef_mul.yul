            // (Σ a_i X^i)(Σ b_j X^j) mod X^5 + X^2 - 1. With d_k = Σ_{i+j=k} a_i b_j:
            // c0 = d0 + d5 - d8, c1 = d1 + d6, c2 = d2 - d5 + d7 + d8, c3 = d3 - d6 + d8, c4 = d4 - d7.
            function ef_mul(a, b) -> r {
                // Pack even and odd coefficients separately in base 2^64.
                // Canonical inputs give at most four products per packed lane: 4*p^2 < 2^64.
                // ee loses only its top coefficient to EVM wraparound; recover it as d8.
                let mask := 0xffffffffffffffff
                let ae := or(or(and(a, 0x7fffffff), shl(64, and(shr(102, a), 0x7fffffff))), shl(128, shr(204, a)))
                let ao := or(and(shr(51, a), 0x7fffffff), shl(64, and(shr(153, a), 0x7fffffff)))
                let be := or(or(and(b, 0x7fffffff), shl(64, and(shr(102, b), 0x7fffffff))), shl(128, shr(204, b)))
                let bo := or(and(shr(51, b), 0x7fffffff), shl(64, and(shr(153, b), 0x7fffffff)))
                let ee := mul(ae, be)
                let oo := mul(ao, bo)
                let cross := add(mul(ae, bo), mul(ao, be))
                let d8 := mul(shr(204, a), shr(204, b))
                let d7 := shr(192, cross)
                let d6 := add(shr(192, ee), shr(128, oo))
                let d5 := and(shr(128, cross), mask)
                r := mod(add(add(and(ee, mask), d5), sub(EF_OFF, d8)), P)
                r := or(r, shl(51, mod(add(and(cross, mask), d6), P)))
                r := or(r, shl(102, mod(add(add(add(and(shr(64, ee), mask), and(oo, mask)), sub(EF_OFF, d5)), add(d7, d8)), P)))
                r := or(r, shl(153, mod(add(add(and(shr(64, cross), mask), d8), sub(EF_OFF, d6)), P)))
                r := or(r, shl(204, mod(add(add(and(shr(128, ee), mask), and(shr(64, oo), mask)), sub(EF_OFF, d7)), P)))
            }
