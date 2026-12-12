                if eq(stage, 6) {
                    let scratch := add(M_DATA, add(DATA_LEN, 32))
                    let indices := shl(5, NUM_QUERIES)
                    let inputLeaves := mul(indices, NUM_INPUT_SLOTS)
                    // Main, permutation and quotient roots in their native calldata order.
                    // The preprocessed root is fixed by this verifier key.
                    calldatacopy(scratch, cd, 96)
                    mcopy(add(scratch, 96), M_IDX, indices)
                    mcopy(add(scratch, add(96, indices)), M_DIG, inputLeaves)
                    let inputs := keccak256(scratch, add(96, add(indices, inputLeaves)))
                    let roots := shl(5, NUM_FRI_ROUNDS)
                    let friLeaves := mul(indices, NUM_FRI_ROUNDS)
                    calldatacopy(scratch, add(cd, CD_FRI_COMMITS), roots)
                    mcopy(add(scratch, roots), M_IDX, indices)
                    mcopy(add(scratch, add(roots, indices)), dig(SLOT_FRI0, 0), friLeaves)
                    mstore(0, inputs)
                    mstore(32, keccak256(scratch, add(roots, add(indices, friLeaves))))
                    return(0, 64)
                }
