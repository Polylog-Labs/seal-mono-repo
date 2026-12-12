# Developer reference

Start with the [SealPool specification](../hash-based/SPEC.md) for note and proof encodings, position identifiers and settlement semantics. The [Solidity implementation](../../seal-pool/packages/contracts/src/contracts/seal/) and [wallet SDK](../../seal-pool/packages/sdk/src/stark/) expose the corresponding interfaces.

Use the [SDK vectors](../../crates/seal-core/testdata/sdk-vectors.json) to compare an independent implementation with the Rust and WebAssembly helpers. The [proving guide](PROVING.md) describes the browser runtime.
