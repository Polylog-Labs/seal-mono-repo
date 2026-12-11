# SealPool prover artifacts

The [release manifest](../../releases/prover/seal-wasm/manifest.json) pins the source and the single-threaded and threaded browser builds. Run `just check-stark-prover` to verify the pins and `just build-stark-prover` to rebuild the package.

Run `just check-generated` to regenerate the Solidity verifier sources and check for differences.
