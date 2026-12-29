# Build the SDK, the contracts and the wallet.
[group('build')]
build: build-sdk build-contracts build-wallet

# Link the pinned Solidity dependencies (seal-pool/packages/contracts/lib) from the physical checkout root.
[group('build')]
setup-contracts *args:
    {{node}} scripts/build/solidity-deps.ts "$@"

# Compile the contracts with Forge.
[group('build')]
build-contracts *args: setup-contracts
    cd seal-pool/packages/contracts && forge build "$@"

# Write the contracts' ABIs to seal-pool/packages/sdk/src/abi. --check fails if they are stale.
[group('build')]
export-abis *args: build-contracts
    {{node}} scripts/build/export-abis.ts "$@"

# Build the TypeScript SDK (@seal-pool/sdk).
[group('build')]
build-sdk *args:
    npm --prefix seal-pool/packages/sdk run build -- "$@"

# Typecheck and build the wallet with Vite alone (no deployment catalog or hosted-output cleanup).
[group('build')]
build-wallet *args:
    npm --prefix apps/web run build -- "$@"

# Build the hosted wallet: the SDK, then the app for the sandbox preview. Pass --target testnet for Sepolia.
[group('build')]
build-web *args:
    {{node}} scripts/build/build-web.ts "$@"

# Build the hosted wallet for the Sepolia deployment pinned in config/sepolia.
[group('build')]
build-testnet:
    {{node}} scripts/build/build-web.ts --target testnet

# Verify both mainnets and build the web wallet with Ethereum, Base and Sepolia.
[group('build')]
build-networks:
    {{node}} scripts/build/build-web.ts --target networks

# Open the combined wallet locally without deploying it.
[group('dev')]
wallet-networks: build-networks
    vite preview apps/web --host 127.0.0.1 --strictPort

# Verify the Ethereum deployment at finality and at the head, then build its wallet.
[group('build')]
build-mainnet:
    {{node}} scripts/build/build-web.ts --target mainnet

# Build the landing page.
[group('build')]
build-landing *args:
    npm --prefix apps/landing run build -- "$@"

# Build the documentation site.
[group('build')]
build-docs *args:
    vite build docs "$@"

# Serve the wallet with Vite, without a chain or relayer.
[group('dev')]
dev-web *args:
    npm --prefix apps/web run dev -- "$@"

# Serve the landing page with Vite.
[group('dev')]
dev-landing *args:
    vite apps/landing "$@"

# Serve the documentation site with Vite.
[group('dev')]
dev-docs *args:
    vite docs --host 127.0.0.1 --port 5174 --strictPort "$@"

# Stop a leftover fork stack and delete .local/position-fork, the fork cache included.
[group('dev')]
dev-fork-clean *args:
    {{node}} scripts/dev/position-fork.ts clean "$@"

# The Rust recipes for crates/ run cargo from crates/, so crates/rust-toolchain.toml's nightly applies.

# Build the hash-based proof CLI (crates/seal-stark-cli, binary `seal-stark`).
[group('prover')]
build-stark-cli *args:
    cd crates && cargo build --release --locked -p seal-stark-cli "$@"

# Single-threaded and WASM-threads builds, into .local/hash-based/wasm. The threaded build needs
# the pinned nightly (build-std) and wasm-pack.
[doc('Build the hash-based browser prover (crates/seal-wasm) with wasm-pack.')]
[group('prover')]
hb-build-prover:
    scripts/hash-based/wasm.sh

# The web app serves releases/prover/seal-wasm under /prover/.
[doc('Rebuild the hash-based browser prover (both builds) and re-pin releases/prover/seal-wasm.')]
[group('prover')]
build-stark-prover:
    {{node}} scripts/build/release-stark-prover.ts --write

# Rebuild both browser prover editions and compare the served bytes without re-pinning.
[group('prover')]
compare-stark-prover:
    {{node}} scripts/build/release-stark-prover.ts --compare

# Pack @seal-pool/prover (crates/seal-wasm/js) from the hash-based browser prover and import it by name.
[group('prover')]
build-prover-package: hb-build-prover
    scripts/hash-based/wasm-package.sh

# Remove the hash-based build outputs: Rust and the Lean model.
[group('prover')]
clean-crates:
    cd crates && cargo clean
    cd formal-verification/hash-based && lake clean
