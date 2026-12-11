# Sepolia runtime and deployment audit

On 11 December 2026, all 34 runtime pins matched the active Sepolia deployment at finalized block **12,316,554**, hash `0x1665114a283a4bdeabd099fd660ff134d6e813eb0edf589a76a5a33a67489dec`. We reconstructed 27 deployed contract images from source `c2bc77e96cbc43f1b4a84503aa03b693729173a6` with the recorded constructor immutables. Seven external dependencies matched their configured pins. All 44 getter checks and all 18 creation-bytecode pins matched. The evidence records the compiler settings, addresses and hashes for each comparison. [Machine-readable snapshot](sepolia-runtime-audit.json)

The hosted wallet’s five prover files matched their release SHA-256 digests and byte counts. Both public relayer endpoints answered HTTP 200. At 2026-12-11T16:05:10+00:00, health reported signing enabled on chain 11155111 and pool `0x0B81B27C1F6Be9e38e3c26a1704733a8605525d3`. The info endpoint offered 16-slot batches for transfers and withdrawals. [Prover manifest](../../../releases/prover/seal-wasm/manifest.json)

The funded wallet rehearsal remains open. It requires receipts for the enabled custody routes, a mixed batch with a skipped row and its fee and nullifier outcomes, and a holder-signed withdrawal during relayer downtime. [Sepolia release issue](https://github.com/Polylog-Labs/seal-mono-repo/issues/54)

## Reproduce the runtime comparison

Build the contracts with the repository's pinned Forge and start a loopback Anvil on port 18545 for data-constructor execution. Point `ETHEREUM_SEPOLIA_RPC` at a read-only endpoint with state at the recorded block, then run the following command from the repository root.

```sh
python3 scripts/hash-based/audit-sepolia-runtime.py 0xbbef8a
```

The audit pins a block number, checks its hash again after all reads, substitutes the recorded immutables in compiler output, and computes the runtime Keccak-256 for comparison. The read-only Sepolia audit and the local constructor calls use separate endpoints.

The command returns a nonzero exit status for a missing or mismatched candidate runtime, creation pin or configuration read. It still prints the comparisons for diagnosis.
