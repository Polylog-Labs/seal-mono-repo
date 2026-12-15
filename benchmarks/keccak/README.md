# Ethereum Keccak-256 in SEAL

## Tree costs

The contracts receive the same leaf, index and 32 siblings. Each returns all 32 parent nodes. The new contract uses the EVM KECCAK256 opcode on the unmodified pair of 32-byte digests. The native comparison uses the same bytes and Ethereum padding. Both check against the final root and the EVM test compares every intermediate node at three path indices.

| Operation | Poseidon1 | Keccak-256 | Change |
| --- | ---: | ---: | ---: |
| One parent, EVM execution gas | 30,239 | 525 | −98.26% |
| Depth-32 path, EVM execution gas | 966,175 | 19,531 | −97.98% |
| Path contract runtime, bytes | 16,822 | 529 | −96.86% |
| Native depth-32 path, median µs | 62.895 | 18.768 | −70.16% |

Percentages use [64827ac](https://github.com/Polylog-Labs/seal-mono-repo/tree/64827ac5d7a8d528ac2e086a8aa31c9701b52cda) as the baseline. Gas covers local EVM execution. It excludes transaction overhead, calldata charges, storage, external calls and proof verification. The 1,088-byte path input and 1,024-byte output match the pool interface.

## Reproduce

Run `python3 summarize.py` from this directory to read [the recorded trials](results). Run `./run.sh` with Linux x86-64, the repository Rust toolchain, Python 3.10+, solc 0.8.36 and geth evm 1.17.11. Set `SOLC` and `EVM` to the binary paths if necessary. To save another set of observations set `SAVE_RESULTS` to a new directory. The baseline commit must be available locally.

Each CPU sample covers 2,000 paths. There are 15 samples per process, three processes and alternating order. The timer measures Linux thread CPU time. The gas test uses Cancun bytecode with 833 optimizer runs, via IR for Keccak and the pinned original Poseidon runtime hash for the baseline. The bytecode digests are in [evm.txt](results/evm.txt). Native tests cover the empty string and `abc`. The Keccak submission uses Ethereum's original padding, which differs from SHA3-256.
