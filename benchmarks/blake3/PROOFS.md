# Direct P100T proofs with BLAKE3

These are single observations of synthetic SEAL proofs on a shared Linux x86-64 host. Each proof passed Plonky3, SEAL’s flat Rust verifier and the generated Solidity verifier. The receipt includes calldata and intrinsic transaction gas. It excludes pool settlement and storage. The same proof bytes were used for every verifier on one side of the comparison.

### Transfer

| Measure | Poseidon1 | BLAKE3 | Change |
| --- | ---: | ---: | ---: |
| Proof bytes | 80,608 | 153,432 | +90.34% |
| Calldata bytes | 83,108 | 157,476 | +89.48% |
| Verifier transaction gas | 4,274,710 | 13,614,500 | +218.49% |
| Calldata floor gas | 3,266,840 | 6,184,830 | +89.32% |
| Verifier + tables deployment gas | 13,751,116 | 9,405,835 | -31.60% |
| Process CPU seconds | 11.5 | 548.73 | +4,671.57% |
| Peak RSS, KiB | 313,552 | 2,531,392 | +707.33% |

## Method

- The baseline is [64827ac](https://github.com/Polylog-Labs/seal-mono-repo/tree/64827ac5d7a8d528ac2e086a8aa31c9701b52cda). The same Rust example selects the same demo operation and witness seed in both builds. Both use the compact prover, one Rayon thread, the release profile and fresh random masks and salts. Proof bytes and total gas can vary slightly across runs.
- The measurements used solc 0.8.36, via IR, 500 optimizer runs, Cancun bytecode and no metadata trailer. Each run deployed a fresh data contract and verifier to a local Anvil 1.5.1 Osaka chain. The constructor creates the constraint evaluator. The script requires both a successful receipt and an ABI-encoded true response. It uses the standard code size limit and a 2²⁴ gas limit per transaction. Deployment totals sum two receipts.
- The [EIP-7623](https://eips.ethereum.org/EIPS/eip-7623) floor is 21,000 + 10 × (zero bytes + 4 × nonzero bytes) for this call without contract creation. Even a free execution path cannot get below that number with the same payload on Osaka.
- User CPU and maximum resident set size are GNU time measurements of the example process. They include proof generation, encoding, one Plonky3 check and 31 flat verification runs. Wall time is sensitive to worker quotas and contention. Neither timing series estimates phone or browser latency. Raw logs are in [results](results/).
- Both direct circuits use a sixteen-row BLAKE3 gadget for a complete unkeyed 64-byte input. The native hash uses the standard Rust implementation. The trace covers four parallel G functions, all seven rounds, the final XOR, root flag and message bit decomposition. Sixteen little-endian 16-bit limbs preserve all 256 output bits. Keccak remains the direct proof transcript and FRI hash. This differs from the single-row Plonky3 component measured for width only in the hash microbenchmark.

## Run locally

Run `./proof.sh transfer` or `./proof.sh eight` in this directory with a full git checkout, the repository Rust toolchain, GNU time, Python 3, Anvil and `SOLC` set to the pinned solc executable. Set `RESULT_DIR` to an empty directory to keep the results in a chosen location. Use a machine with ample free memory and run the proofs sequentially. The script uses only local test accounts and creates a temporary baseline source tree. It never broadcasts to a public chain.

```sh
python3 report.py results transfer
```

This benchmark covers direct proofs. A batch certificate, client WASM performance and migration of existing notes require separate evaluation.
