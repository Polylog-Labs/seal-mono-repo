# SealPool prover artifacts

The [release manifest](../../releases/prover/seal-wasm/manifest.json) pins the source and the single-threaded and threaded browser builds. Run `just check-stark-prover` to verify the pins and `just compare-stark-prover` to rebuild both editions without changing the pins. Use `just build-stark-prover` to replace them in a reviewed update.

Build the wallet CLI, relayer and batch prover together with `just build-release-native`. Compare all three with the second builder’s record before signing. [Release procedure](../../scripts/release/README.md#reproducible-builds)

Run `just check-generated` to regenerate the Solidity verifier sources and check for differences.
