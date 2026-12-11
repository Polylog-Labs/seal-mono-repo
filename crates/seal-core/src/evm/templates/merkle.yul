            function sort_queries() {
                for { let i := 0 } lt(i, NUM_QUERIES) { i := add(i, 1) } {
                    let pi := add(M_PERM, shl(5, i))
                    let v := or(shl(8, mload(add(M_IDX, shl(5, i)))), i)
                    for { } gt(pi, M_PERM) { pi := sub(pi, 32) } {
                        let u := mload(sub(pi, 32))
                        if lt(u, v) { break }
                        mstore(pi, u)
                    }
                    mstore(pi, v)
                }
            }
            function h2(a, b) -> h {
                mstore(0, a)
                mstore(32, b)
                h := keccak256(0, 64)
            }
            // The three input-batch trees (same height, same indices) walked in lockstep; their
            // sibling streams are interleaved (one sibling per tree per missing node). Frontier
            // entries (key, d0, d1, d2) in M_W (the DEEP weights are dead by now).
            function merkle3(r0, r1, r2, sp) -> sp2 {
                let wp := M_W
                let last := not(0)
                for { let i := 0 } lt(i, NUM_QUERIES) { i := add(i, 1) } {
                    let v := mload(add(M_PERM, shl(5, i)))
                    let k := shr(8, v)
                    let dq := add(M_DIG, shl(5, and(v, 0xff)))
                    let d0 := mload(dq)
                    let d1 := mload(add(dq, 640))
                    let d2 := mload(add(dq, 1280))
                    switch eq(k, last)
                    case 1 {
                        if iszero(and(eq(d0, mload(sub(wp, 96))), and(eq(d1, mload(sub(wp, 64))), eq(d2, mload(sub(wp, 32)))))) { fail(9) }
                    }
                    default {
                        mstore(wp, k)
                        mstore(add(wp, 32), d0)
                        mstore(add(wp, 64), d1)
                        mstore(add(wp, 96), d2)
                        wp := add(wp, 128)
                        last := k
                    }
                }
                let end := wp
                for { let level := 0 } lt(level, LOG_LDE) { level := add(level, 1) } {
                    let rp := M_W
                    wp := M_W
                    for { } lt(rp, end) { } {
                        let k := mload(rp)
                        let np := add(rp, 128)
                        switch and(k, 1)
                        case 0 {
                            switch and(lt(np, end), eq(mload(np), or(k, 1)))
                            case 1 {
                                mstore(add(wp, 32), h2(mload(add(rp, 32)), mload(add(np, 32))))
                                mstore(add(wp, 64), h2(mload(add(rp, 64)), mload(add(np, 64))))
                                mstore(add(wp, 96), h2(mload(add(rp, 96)), mload(add(np, 96))))
                                np := add(np, 128)
                            }
                            default {
                                mstore(add(wp, 32), h2(mload(add(rp, 32)), calldataload(sp)))
                                mstore(add(wp, 64), h2(mload(add(rp, 64)), calldataload(add(sp, 32))))
                                mstore(add(wp, 96), h2(mload(add(rp, 96)), calldataload(add(sp, 64))))
                                sp := add(sp, 96)
                            }
                        }
                        default {
                            mstore(add(wp, 32), h2(calldataload(sp), mload(add(rp, 32))))
                            mstore(add(wp, 64), h2(calldataload(add(sp, 32)), mload(add(rp, 64))))
                            mstore(add(wp, 96), h2(calldataload(add(sp, 64)), mload(add(rp, 96))))
                            sp := add(sp, 96)
                        }
                        mstore(wp, shr(1, k))
                        wp := add(wp, 128)
                        rp := np
                    }
                    end := wp
                }
                if iszero(and(eq(end, add(M_W, 128)), iszero(mload(M_W)))) { fail(8) }
                if iszero(and(eq(mload(add(M_W, 32)), r0), and(eq(mload(add(M_W, 64)), r1), eq(mload(add(M_W, 96)), r2)))) { fail(8) }
                sp2 := sp
            }
            // Pruned multi-path check (Plonky3 walk order: level, then position), consuming the
            // sibling stream from sp. Equal keys must carry equal digests.
            function merkle(list, shift, logh, root, sp) -> sp2 {
                // Frontier (key, digest), deduplicated, in M_LIST.
                let dig := add(M_DIG, mul(list, 640))
                let wp := M_LIST
                let last := not(0)
                for { let i := 0 } lt(i, NUM_QUERIES) { i := add(i, 1) } {
                    let v := mload(add(M_PERM, shl(5, i)))
                    let k := shr(add(8, shift), v)
                    let d := mload(add(dig, shl(5, and(v, 0xff))))
                    switch eq(k, last)
                    case 1 { if iszero(eq(d, mload(sub(wp, 32)))) { fail(9) } }
                    default {
                        mstore(wp, k)
                        mstore(add(wp, 32), d)
                        wp := add(wp, 64)
                        last := k
                    }
                }
                let end := wp
                for { let level := 0 } lt(level, logh) { level := add(level, 1) } {
                    let rp := M_LIST
                    wp := M_LIST
                    for { } lt(rp, end) { } {
                        let k := mload(rp)
                        switch and(k, 1)
                        case 0 {
                            mstore(0, mload(add(rp, 32)))
                            rp := add(rp, 64)
                            // The right sibling is the next frontier entry, or comes from the stream.
                            switch and(lt(rp, end), eq(mload(rp), or(k, 1)))
                            case 1 {
                                mstore(32, mload(add(rp, 32)))
                                rp := add(rp, 64)
                            }
                            default {
                                mstore(32, calldataload(sp))
                                sp := add(sp, 32)
                            }
                        }
                        default {
                            mstore(0, calldataload(sp))
                            sp := add(sp, 32)
                            mstore(32, mload(add(rp, 32)))
                            rp := add(rp, 64)
                        }
                        mstore(wp, shr(1, k))
                        mstore(add(wp, 32), keccak256(0, 64))
                        wp := add(wp, 64)
                    }
                    end := wp
                }
                if iszero(and(eq(end, add(M_LIST, 64)), and(iszero(mload(M_LIST)), eq(mload(add(M_LIST, 32)), root)))) { fail(8) }
                sp2 := sp
            }
