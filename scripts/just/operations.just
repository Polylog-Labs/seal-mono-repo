# Print the repository release version. Pass --verify-tag to check the tag at HEAD.
[group('release')]
release-version *args:
    @{{node}} scripts/release/version.ts "$@"

# List every committed path changed since the reviewed source. Supply two full commit SHAs.
[group('release')]
compare-release-sources reviewed candidate:
    @{{node}} scripts/release/compare-sources.ts "$1" "$2"

# Verify local Ethereum build inputs, creation pins and sizes. No RPC or signer.
[group('release')]
check-ethereum-build: check-production-toolchain check-stark-prover check-generated
    {{node}} --test scripts/tests/unit/specification.test.ts
    {{node}} scripts/lib/action-gas.ts --check
    {{node}} scripts/release/ethereum-build.ts

# Compare the launch inputs with the pinned 0.5.0-rc-0 source.
[group('release')]
check-launch-freeze:
    #!/bin/sh
    set -eu
    source_commit=47409fc1edd9beff9ca4d50a4cc755ee4c796a6e
    contracts=seal-pool/packages/contracts
    sdk=seal-pool/packages/sdk/src
    set -- crates vendor releases/prover "$sdk/stark" "$sdk/xwing.ts" "$sdk/mnemonic.ts" \
        "$contracts/src" "$contracts/lib" "$contracts/foundry.toml" "$contracts/remappings.txt" \
        "$contracts/test/mocks" "$contracts/test/fixtures/seal/batch/root16.key" \
        "$contracts/deployments/profiles/ethereum.json" "$contracts/deployments/profiles/base.json" \
        config/npm/package-lock.json config/production-toolchain.json
    git diff --stat --exit-code "$source_commit" -- "$@"
    extra=$(git ls-files --others --exclude-standard -- "$@")
    if [ -n "$extra" ]; then
        printf 'Untracked files in frozen launch inputs\n%s\n' "$extra" >&2
        exit 1
    fi

# Compare a public Ethereum deployment candidate against two finalized RPC views. No signer required.
[group('release')]
check-ethereum-candidate *args: check-launch-freeze
    @{{node}} scripts/release/ethereum-candidate.ts "$@"

# Compare the Base candidate with the pinned accounts and two finalized RPCs.
[group('release')]
check-base-candidate *args: check-launch-freeze
    @{{node}} scripts/release/base-candidate.ts "$@"

# Collect finalized Sepolia runtime, receipt and hosted build evidence. Requires Anvil on 18545.
[group('release')]
check-sepolia-release *args: check-launch-freeze
    @just --quiet build-sdk >&2
    @just --quiet build-contracts >&2
    @{{node}} scripts/release/sepolia.ts "$@"

# Cross-check finalized settlement calls and receipts using two public Sepolia providers.
[group('release')]
check-sepolia-batches from_block to_block:
    @{{node}} scripts/release/sepolia-batches.ts "$@"

# Check mock quotes in both directions at one Sepolia block. Defaults to the head.
[group('release')]
check-sepolia-markets *args:
    @{{node}} scripts/release/sepolia-markets.ts "$@"

# Check a finalized four-call batch against the Sepolia verifier and both configured providers.
[group('release')]
check-sepolia-route inputs fri certification settlement:
    @{{node}} scripts/release/sepolia-route.ts "$@"

# Package the built wallet as a relayer-served mirror site (run just build-web first).
[group('release')]
mirror-package *args:
    {{node}} scripts/mirror/package.ts "$@"

# Point an ENS name at the published site release. A dry run unless --broadcast.
[group('release')]
mirror-ens *args:
    {{node}} scripts/mirror/publish-ens.ts "$@"

# Create the relayer's executor and its settings (make init).
[group('relayer')]
intent-init *args:
    make init "$@"

# Build and start the relayer (make run).
[group('relayer')]
intent-run *args:
    make run "$@"

# Migrate the relayer's transfer and intent-book schema as the database owner (make delivery-migrate).
[group('relayer')]
relayer-delivery-migrate *args:
    make delivery-migrate "$@"

# Measure the relayed actions' gas on an Anvil mainnet fork and write config/measured-gas.json.
[group('relayer')]
measure-gas *args: build-sdk build-contracts build-stark-cli
    {{node}} scripts/tests/integration/relayer-seal-fork.ts --write-gas "$@"

# Measure gas with the native release from this checkout and no local Rust rebuild.
[group('relayer')]
measure-release-gas binaries *args: build-sdk build-contracts check-stark-prover
    {{node}} scripts/tests/integration/relayer-seal-fork.ts --write-gas --binaries "$@"

# Aggregate wallet proofs live. Pass --count N for the wallet count or --explain for proof details.
[group('prover')]
demo-batch *args:
    scripts/hash-based/demo-batch.sh "$@"

# Prove two fresh consolidations (8 -> 1, and 3 + 5 dummies -> 1); Rust only.
[group('prover')]
demo-consolidate:
    cd crates && cargo run --release --locked -q -p seal-stark-cli -- demo-consolidate

# Prove a fresh transfer and withdraw, verify both in Rust and the withdraw in the EVM.
[group('prover')]
demo-transact *args: setup-contracts
    scripts/hash-based/demo-transact.sh "$@"

# Regenerate the hash-based verifiers, hasher, test vectors, SPEC domain tables and SDK vectors.
[group('prover')]
generate-verifiers:
    cd crates && cargo run --release --locked -q -p seal-stark-cli -- gen-sol-hasher
    cd crates && cargo run --release --locked -q -p seal-stark-cli -- gen-sol-transact
    cd crates && cargo run --release --locked -q -p seal-stark-cli -- gen-sol-root --key ../seal-pool/packages/contracts/test/fixtures/seal/batch/root16.key --name RootTransact16P100 --paths 1
    cd crates && cargo run --release --locked -q -p seal-stark-cli -- gen-sol-consolidate
    cd crates && cargo run --release --locked -q -p seal-stark-cli -- vectors
    cd crates && cargo run --release --locked -q -p seal-stark-cli -- gen-domains
    cd crates && cargo run --release --locked -q -p seal-stark-cli -- gen-sdk-vectors

# Build all three pinned Linux release binaries in .local/release-native.
[group('release')]
build-release-native:
    @{{node}} scripts/build/release-native.ts

# Compare this checkout's release bytes and build record with a second builder's native.json.
[group('release')]
compare-release-native other:
    @{{node}} scripts/build/release-native.ts --compare "$1"
