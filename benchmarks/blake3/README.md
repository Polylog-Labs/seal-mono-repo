# BLAKE3 measurements for SEAL

Compare the current Poseidon1-16, standard [BLAKE3](https://c2sp.org/BLAKE3) and Ethereum Keccak-256 on the same ordered, depth-32 path. This directory is separate from the release build.

| Work | Poseidon1 | BLAKE3 | Keccak-256 |
| --- | ---: | ---: | ---: |
| Native path, µs | 72.175 | 3.022 (−95.81%) | 23.410 (−67.56%) |
| EVM node, gas | 30,239 | 29,286 (−3.15%) | 525 (−98.26%) |
| EVM path including all intermediate outputs, gas | 966,175 | 936,907 (−3.03%) | 19,531 (−97.98%) |
| Path contract runtime, bytes | 16,822 | 4,378 (−73.97%) | 529 (−96.86%) |

Negative percentages are reductions relative to Poseidon1. The path call consumes 1,088 bytes and returns 1,024 bytes. Gas covers local EVM execution, excluding transaction fees, calldata pricing, external call overhead, storage and proof verification. The Keccak column is a separate comparison. The circuit and the pool must agree about every tree node.

## Reproduce

Run `python3 summarize.py` here to recompute the percentages from [raw measurements](results). Run `./run.sh` for a fresh trial. Set `SAVE_RESULTS` to a fresh directory to keep raw results. The experiment uses Linux x86-64, Rust nightly-2026-03-04 in release mode, Python 3.10 or later, curl, sha256sum, solc 0.8.36 and geth evm 1.17.11. Set `SOLC` and `EVM` for nondefault binary paths. The baseline contract comes from Git at [64827ac](https://github.com/Polylog-Labs/seal-mono-repo/tree/64827ac5d7a8d528ac2e086a8aa31c9701b52cda). Fetch this commit first in a shallow checkout.

The runner downloads the upstream [BLAKE3 test vectors](https://github.com/BLAKE3-team/BLAKE3/blob/3d2992d47ca48a023da9f20dd458d1dadc3ab895/test_vectors/test_vectors.json) by commit and checks their SHA-256. Set `BLAKE3_VECTORS` to a local copy for an offline run with cached crates. Rust checks the unkeyed, keyed and key derivation outputs, including extended output and split updates. Solidity implements the unkeyed hash with 32 output bytes, seven rounds per compression, block flags, counters, chunk chaining and parent nodes. It checks all 35 unkeyed vectors, from zero to 102,400 bytes.

- The native test rotates the three implementations after a warmup. Each of three processes records 15 samples per function, each averaging 2,000 sequential paths on one thread with different leaves. The table reports the median of 45 thread CPU times on a shared DigitalOcean Intel VM. The Poseidon1 path stays in field representation until the root. These times depend on the host, including its vector instructions.
- The EVM test uses the original Poseidon1 contract with an asserted runtime SHA-256. All contracts target Cancun at 833 optimizer runs with no metadata trailer. Poseidon1 uses its deployed compilation pipeline. The two Solidity comparison contracts use via-IR. The runner checks the all-left root against Rust for each implementation and compares all intermediate nodes against individual pair calls for three path indexes.
- The 164 Poseidon1 columns and 9,168 BLAKE3 columns printed by the runner are the layouts of two available Plonky3 components. Their ratio does not estimate prover time, proof size or verifier gas. A chain of 32 full BLAKE3 hashes on 64-byte inputs has a different cost in a field proof than in native code.

## Batch-client measurements

Run `./client.sh` for the native client proof. Use `./client.sh recursive`
for the separate recursive verifier experiment. It proves a transaction,
packs that proof into a verifier circuit and runs the witness generator. The
same script selects the original field-permutation backend at the baseline
commit. Both measurements use that revision's batch client settings and the
same demo wallet action. They stop before the first parent proof. Neither
measures the gas of a full batch.
