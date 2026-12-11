                // Path-only transactions authenticate exactly one claim. Indices are full EVM
                // words, followed by slot-major leaf hashes. No field checks depend on these
                // supplied indices until the verified prefix independently reproduces the claim.
                if or(eq(stage, 7), eq(stage, 8)) {
                    let fri := eq(stage, 8)
                    let roots := 96
                    let slots := NUM_INPUT_SLOTS
                    let dest := M_DIG
                    if fri {
                        roots := shl(5, NUM_FRI_ROUNDS)
                        slots := NUM_FRI_ROUNDS
                        dest := dig(SLOT_FRI0, 0)
                    }
                    let indices := shl(5, NUM_QUERIES)
                    let leaves := mul(indices, slots)
                    let head := add(roots, add(indices, leaves))
                    if or(lt(len, head), mod(sub(len, head), 32)) { fail(1) }
                    calldatacopy(M_IDX, add(cd, roots), indices)
                    for { let q := 0 } lt(q, NUM_QUERIES) { q := add(q, 1) } {
                        if shr(LOG_MAX, mload(add(M_IDX, shl(5, q)))) { fail(1) }
                    }
                    calldatacopy(dest, add(cd, add(roots, indices)), leaves)
                    sort_queries()
                    let sp := add(cd, head)
                    switch fri
                    case 0 { sp := merkle_inputs(sp) }
                    default { sp := merkle_fri(sp, cd) }
                    if iszero(eq(sp, add(cd, len))) { fail(1) }
                    // The scratch space above all verifier regions can grow to fit the claim.
                    let scratch := add(M_DATA, add(DATA_LEN, 32))
                    calldatacopy(scratch, cd, head)
                    mstore(0, keccak256(scratch, head))
                    mstore(32, 0)
                    return(0, 64)
                }
                if and(eq(stage, 6), iszero(eq(len, CD_SIBLINGS))) { fail(1) }
