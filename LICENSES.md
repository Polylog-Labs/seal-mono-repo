# Licenses

The application, SDK, memo client, relayer, command-line wallet, contracts, documentation and repository tooling are distributed under the [MIT license](LICENSE). The Rust proof crates, browser prover and its pinned WebAssembly builds are licensed under MIT OR Apache-2.0.

## Third-party notices

- The vendored Plonky3 recursion library is dual licensed. Its [MIT license](vendor/p3-recursion-3a69ba6/LICENSE-MIT), [Apache license](vendor/p3-recursion-3a69ba6/LICENSE-APACHE) and [patch notes](vendor/PATCHES.md) accompany the source.
- Manrope, DM Sans and Onest use the SIL Open Font License. Their notices accompany the files in [the shared fonts directory](apps/shared/fonts/) and [the wallet](apps/web/public/fonts/).
- The token artwork retains its owners’ marks and the [Trust Wallet assets license](apps/web/public/tokens/LICENSE.txt).
- The bundled [hash-wasm Argon2 implementation](apps/web/src/vendor/hash-wasm-argon2.js) retains its MIT notice and the notices of its embedded code.

Dependencies installed by npm, Cargo and Foundry retain their respective licenses.
