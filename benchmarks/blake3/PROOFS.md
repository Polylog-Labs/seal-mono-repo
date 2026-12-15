# Direct P100T proofs with BLAKE3

These are single observations of SEAL proofs on synthetic inputs on a shared Linux x86-64 host. Each direct proof passed Plonky3, SEAL’s flat Rust verifier and the generated Solidity verifier. Batch clients use a separate native verifier. The receipt includes calldata and intrinsic transaction gas. It excludes pool settlement and storage. The same proof bytes were used for every verifier on one side of the comparison.

## Revised layout

### Transfer

| Measure | Poseidon1 | BLAKE3 | Change |
| --- | ---: | ---: | ---: |
| Proof bytes | 80,608 | 151,232 | +87.61% |
| Calldata bytes | 83,108 | 155,268 | +86.83% |
| Verifier transaction gas | 4,274,710 | 12,989,407 | +203.87% |
| Calldata floor gas | 3,266,840 | 6,098,250 | +86.67% |
| Verifier + tables deployment gas | 13,751,116 | 9,442,168 | -31.34% |
| Proving wall time, ms | 14,558 | 361,013 | +2,379.83% |
| Flat verification mean, µs | 5,604 | 31,736 | +466.31% |
| Process user CPU seconds | 11.5 | 157.03 | +1,265.48% |
| Peak RSS, KiB | 313,552 | 951,920 | +203.59% |

### Eight-input consolidation

| Measure | Poseidon1 | BLAKE3 | Change |
| --- | ---: | ---: | ---: |
| Proof bytes | 84,476 | 159,256 | +88.52% |
| Calldata bytes | 87,524 | 164,868 | +88.37% |
| Verifier transaction gas | 4,313,062 | 14,404,521 | +233.97% |
| Calldata floor gas | 3,430,580 | 6,436,740 | +87.63% |
| Verifier + tables deployment gas | 13,169,874 | 11,312,056 | -14.11% |
| Proving wall time, ms | 26,645 | 1,106,935 | +4,054.38% |
| Flat verification mean, µs | 5,597 | 47,832 | +754.60% |
| Process user CPU seconds | 20.85 | 576.35 | +2,664.27% |
| Peak RSS, KiB | 621,232 | 1,903,300 | +206.38% |

### Withdrawal

| Measure | Poseidon1 | BLAKE3 | Change |
| --- | ---: | ---: | ---: |
| Proof bytes | 79,264 | 151,360 | +90.96% |
| Calldata bytes | 81,764 | 155,396 | +90.05% |
| Verifier transaction gas | 4,246,074 | 12,990,777 | +205.95% |
| Calldata floor gas | 3,214,280 | 6,105,500 | +89.95% |
| Verifier + tables deployment gas | 13,667,042 | 9,442,168 | -30.91% |
| Proving wall time, ms | 12,790 | 197,833 | +1,446.78% |
| Flat verification mean, µs | 8,441 | 20,597 | +144.01% |
| Process user CPU seconds | 9.45 | 147.37 | +1,459.47% |
| Peak RSS, KiB | 313,680 | 951,792 | +203.43% |

### Three inputs with five dummy notes

| Measure | Poseidon1 | BLAKE3 | Change |
| --- | ---: | ---: | ---: |
| Proof bytes | 84,412 | 159,416 | +88.85% |
| Calldata bytes | 87,460 | 165,028 | +88.69% |
| Verifier transaction gas | 4,304,972 | 14,407,004 | +234.66% |
| Calldata floor gas | 3,427,150 | 6,443,590 | +88.02% |
| Verifier + tables deployment gas | 13,169,874 | 11,312,056 | -14.11% |
| Proving wall time, ms | 27,827 | 763,793 | +2,644.79% |
| Flat verification mean, µs | 7,111 | 43,131 | +506.54% |
| Process user CPU seconds | 20.58 | 504.09 | +2,349.42% |
| Peak RSS, KiB | 621,232 | 1,903,244 | +206.37% |

## Native batch client

| Measure | Poseidon1 | BLAKE3 | Change |
| --- | ---: | ---: | ---: |
| Serialized client proof bytes | 92,972 | 268,441 | +188.73% |
| Proving wall time, ms | 83,806 | 45,712 | -45.45% |
| Client verification mean, µs | 94,208 | 26,209 | -72.18% |
| Process user CPU seconds | 32.97 | 33.1 | +0.39% |
| Peak RSS, KiB | 436,416 | 2,769,888 | +534.69% |

One transfer slot before recursive aggregation, using the standard native prover. Both builds decoded and re-encoded the serialized proof, then verified it 31 times. The original slot uses 22 queries with log blowup 9 and the new one uses 34 with log blowup 6. Both use 16 bits of query grinding. The BLAKE3 slot has full byte digests, the new challenger and the same 124 public values as a direct transfer. The numbers exclude submission, settlement and root verification. These runs had different CPU contention. Wall time includes waiting for the CPU, and the nearly equal process user times give no evidence of a large proving speedup. The browser uses the compact mode and has a separate memory budget.

## First layout, transfer only

The [first implementation](https://github.com/Polylog-Labs/seal-mono-repo/tree/9d9a812) used 16 rows per hash and retained the old FRI settings. It is included to show what changed during this experiment. Its transfer trace was 4,096 × 683. The larger trace lowered the Plonky3 estimator from 105 to 103 bits. The branch now uses a different layout and parameters.

| Measure | Poseidon1 | BLAKE3 | Change |
| --- | ---: | ---: | ---: |
| Proof bytes | 80,608 | 153,432 | +90.34% |
| Calldata bytes | 83,108 | 157,476 | +89.48% |
| Verifier transaction gas | 4,274,710 | 13,614,500 | +218.49% |
| Calldata floor gas | 3,266,840 | 6,184,830 | +89.32% |
| Verifier + tables deployment gas | 13,751,116 | 9,405,835 | -31.60% |
| Proving wall time, ms | 14,558 | 734,168 | +4,943.06% |
| Flat verification mean, µs | 5,604 | 26,252 | +368.45% |
| Process user CPU seconds | 11.5 | 548.73 | +4,671.57% |
| Peak RSS, KiB | 313,552 | 2,531,392 | +707.33% |

## Method

- The baseline is [64827ac](https://github.com/Polylog-Labs/seal-mono-repo/tree/64827ac5d7a8d528ac2e086a8aa31c9701b52cda). The same Rust example selects the same demo operation and witness seed in both builds. The direct runs use the compact prover, one Rayon thread, the release profile and fresh random masks and salts. Proof bytes and total gas can vary slightly across runs.
- Both revised circuits use [32 rows per BLAKE3 hash](../../docs/hash-based/BLAKE3.md) and constrain every output bit. P100T changes from 17 queries, 22 grinding bits and log blowup 10 to 24 queries, 24 grinding bits and log blowup 7, with eight quotient chunks. Thus the measured deltas include parameters, encoding, layout and prover changes. The target is 105 bits on the Plonky3 estimator for each direct circuit. This estimate is specific to that model and covers only part of a protocol.
- The measurements used solc 0.8.36, via IR, 500 optimizer runs, Cancun bytecode and no metadata trailer. Each run deployed a fresh data contract and verifier to a local Anvil 1.5.1 Osaka chain. The constructor creates the constraint evaluator. The script requires both a successful receipt and an ABI-encoded true response. It uses the standard code size limit and a 2²⁴ gas limit per transaction. Deployment totals sum two receipts.
- The [EIP-7623](https://eips.ethereum.org/EIPS/eip-7623) floor is 21,000 + 10 × (zero bytes + 4 × nonzero bytes) for this call without contract creation. It bounds the gain possible from optimizing execution alone at a fixed payload.
- CPU seconds and peak resident memory are GNU time measurements of the example process. They include proving, encoding, one Plonky3 check and 31 flat verification runs. The proving and verification timers use elapsed time, which includes CPU scheduling delays. Each native verifier number is the elapsed mean of 31 runs. The client slot uses a single proving run and 31 checks as well. Different quotas, contention and random grinding affect these times. Neither timing series estimates phone or browser latency. [Raw results](results/) include proof parameters.
- The native hash uses the standard Rust implementation. The trace covers four parallel G functions, all seven rounds, the final XOR, root flag and message bit decomposition. Sixteen little-endian 16-bit limbs preserve all 256 output bits. Keccak remains the direct proof transcript and FRI hash. This differs from the single-row Plonky3 component measured for width only in the hash microbenchmark.

## Run locally

Run `./proof.sh transfer`, `./proof.sh withdraw`, `./proof.sh eight` or `./proof.sh three` in this directory with a full git checkout, the repository Rust toolchain, GNU time, Python 3, Anvil and `SOLC` set to the pinned solc executable. Set `RESULT_DIR` to an empty directory to keep results. Use a machine with ample free memory and run proofs sequentially. The script uses only local test accounts and creates a temporary baseline source tree. It never broadcasts to a public chain.

```sh
python3 report.py results/initial transfer
python3 report.py results transfer
python3 report.py results withdraw
python3 report.py results eight
python3 report.py results three
python3 report.py results client
```

Run `./client.sh` to measure the native batch slot separately. A batch certificate, client WASM performance and migration of existing notes require separate evaluation.
