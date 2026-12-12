# Integrating the SealPool prover

## Rust toolchains

The native prover and CLI build with the stable toolchain specified in [the CLI manifest](../../seal-cli/Cargo.toml). The threaded browser prover uses the nightly specified in [the prover toolchain file](../../crates/rust-toolchain.toml) to build the Rust standard library with WebAssembly atomics.

Run `just build-stark-prover` to regenerate the single-threaded and threaded browser packages. The release manifest records the source, toolchain and served file digests. The web build checks these pins before installing the packages. See the [SealPool specification](SPEC.md) for the proof formats used by the wallet.
