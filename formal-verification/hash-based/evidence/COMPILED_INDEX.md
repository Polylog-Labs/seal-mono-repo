# Compiled FRI query indices

The verifier reverses bits to turn a physical row into an exponent. The Solidity
optimizer moves masks between shifts, so the compiled sequence can look different
from the source. This check connects those instructions to the same index used by
the Lean query proofs.

| Runtime | Copies | Bytes per block | Instructions | Result |
| --- | ---: | ---: | ---: | --- |
| TransactVerifierP100T | 2 | 134 | 79 | Reverse the low 19 bits |
| ConsolidateVerifierP100T | 2 | 134 | 79 | Reverse the low 20 bits |
| RootVerifierTransact16P100 | 2 | 123 | 71 | Reverse the low 32 bits |

## Reproduce

Use the [pinned tools](../../../CONTRIBUTING.md) and run from the repository root.

```sh
just install
just check-compiled-index
just formally-verify-stark-arklib
(cd formal-verification/hash-based/arklib && lake env lean ../evidence/CompiledIndexAxioms.lean)
```

The [extractor](../../../scripts/hash-based/compiled_reversal.py) checks Forge source
hashes, walks instruction boundaries and reports each matching offset. Within each
profile the copies must agree, end immediately before the return sequence and
avoid immutable substitutions. The extracted bytes must equal the checked-in
[Lean input](../arklib/SealStark/QueryIndexBytes.lean). The extractor and the
compiler are outside Lean's trusted kernel.

When a compiler or verifier change alters the bytes, inspect the new instruction
sequence. Use `python3 -B scripts/hash-based/compiled_reversal.py --write` to
regenerate the input, review the diff and repeat both checks. Moving a block
without changing its bytes leaves the arithmetic proof unchanged.

For an independent execution check, set `SEAL_GETH_EVM` to Geth's local `evm`
executable. Without it, the four extractor tests run and the Geth test skips.

```sh
SEAL_GETH_EVM="$(command -v evm)" python3 -B scripts/hash-based/test_compiled_reversal.py -v
```

This replays 260 words per profile, including all 256 single-bit inputs.
It compares each result with a string reversal and checks the word under the
operands. It makes no RPC calls.

## Scope

[IndexMachine](../arklib/SealStark/IndexMachine.lean) models the
[stack instructions][stack] and [bitwise instructions][bits] used here.
The block starts at `DUP1` with the index on top and ends before `SWAP1 JUMP`.
[IndexSpec](../arklib/SealStark/IndexSpec.lean) proves by kernel reduction that
the code consumes exactly the block, preserves the stack below the index and
returns its initial free capacity. Six free slots suffice. With five, execution
fails. An entry stack including the index can therefore contain at most
1,018 of the [1,024 slots][limit].

[CompiledIndex](../arklib/SealStark/CompiledIndex.lean) derives the result
from bitwise OR preservation and equality on zero and every single-bit word.

- `direct` gives the exponent of `QueryDomain` for every 32-bit query draw.
  `direct_yul` connects the result to the parsed direct verifier.
- `settlement` recovers the reversal of a valid index of any width up to 32
  from the high bits of the result. `settlement_yul` specializes this to the
  24-bit input to `revmax`. The caller's shift is outside the block.

The model assumes sufficient gas. Every instruction in these blocks costs
three gas under the [Cancun schedule][gas], giving 237 and 213 gas per block.
These counts exclude the caller and the return. No theorem here establishes
reachability, the origin of the index, correctness of the return destination,
whole-program gas, or verifier soundness. The eight-slot research verifier
is outside this comparison.

[stack]: https://github.com/ethereum/execution-specs/blob/c6b189512483884d9cf10faef40bd186703a0803/src/ethereum/forks/cancun/vm/instructions/stack.py
[bits]: https://github.com/ethereum/execution-specs/blob/c6b189512483884d9cf10faef40bd186703a0803/src/ethereum/forks/cancun/vm/instructions/bitwise.py
[limit]: https://github.com/ethereum/execution-specs/blob/c6b189512483884d9cf10faef40bd186703a0803/src/ethereum/forks/cancun/vm/stack.py
[gas]: https://github.com/ethereum/execution-specs/blob/c6b189512483884d9cf10faef40bd186703a0803/src/ethereum/forks/cancun/vm/gas.py
