# TypeScript

# Lint the TypeScript with oxlint (config/oxlint.json).
[group('lint')]
lint-typescript *args:
    npm --prefix config/npm exec --yes --package=oxlint@1.94.0 -- oxlint --config config/oxlint.json . "$@"

# Format with Prettier. In docs, follow a `> [!NOTE]` marker with a line holding only `>` (just test-docs checks).
[group('lint')]
format *args:
    prettier --write apps/web/src apps/web/e2e scripts docs README.md config/npm/package.json "$@"

# Typecheck the SDK build, its separate test directory and the wallet.
[group('test')]
typecheck: build-sdk typecheck-web
    tsc -p seal-pool/packages/sdk/tsconfig.test.json

# Typecheck the wallet (apps/web).
[group('test')]
typecheck-web *args:
    npm --prefix apps/web run typecheck -- "$@"

# Test the repository, build and release checks. Pass Node test options before the files.
[group('test')]
test-repository *args: build-sdk
    {{node}} --test "$@" scripts/tests/unit/*.test.ts

# Test deployment planning, custody checks and the journal without sending transactions.
[group('test')]
test-deploy *args:
    {{node}} --test "$@" scripts/tests/deploy/*.test.ts

# Measure the scripts/lib modules loaded by the local Node suites, one test file at a time.
[group('test')]
test-script-coverage: build-sdk
    {{node}} --test --test-concurrency=1 --experimental-test-coverage '--test-coverage-include=scripts/lib/*.ts' scripts/tests/unit/*.test.ts scripts/tests/deploy/*.test.ts

# Run the SDK's unit tests.
[group('test')]
test-sdk *args:
    npm --prefix seal-pool/packages/sdk run test -- "$@"

# Run the wallet's unit tests (Vitest).
[group('test')]
test-web *args:
    npm --prefix apps/web run test -- "$@"

# Run the landing page's unit tests.
[group('test')]
test-landing *args:
    npm --prefix config/npm exec -- vitest run --root apps/landing --exclude 'e2e/**' "$@"

# Include unimported sources. Vitest writes each report outside the package it measures.
coverage_flags := "--maxWorkers=1 --testTimeout=30000 --coverage.enabled --coverage.provider=istanbul --coverage.reporter=text-summary --coverage.reporter=json-summary --coverage.reporter=html '--coverage.exclude=**/*.test.{ts,tsx}' '--coverage.exclude=**/*.d.ts'"

# Measure SDK unit coverage in .local/coverage/sdk.
[group('test')]
test-sdk-coverage *args:
    just test-sdk {{coverage_flags}} --coverage.reportsDirectory="$PWD/.local/coverage/sdk" '--coverage.include=src/**/*.ts' "$@"

# Combine SDK unit coverage with the wallet and statement checks on a local Ethereum fork.
[group('test')]
test-sdk-fork-coverage block: build-sdk build-contracts check-stark-prover
    STARK_SDK_FORK_BLOCK="$1" vitest run --config scripts/tests/integration/sdk-coverage.config.ts

# Measure wallet and server unit coverage in .local/coverage/web.
[group('test')]
test-web-coverage *args: build-sdk
    just test-web {{coverage_flags}} --coverage.reportsDirectory="$PWD/.local/coverage/web" '--coverage.include=src/**/*.{ts,tsx}' '--coverage.include=server/**/*.ts' '--coverage.exclude=src/test-storage-setup.ts' "$@"

# Measure landing page unit coverage in .local/coverage/landing.
[group('test')]
test-landing-coverage *args:
    just test-landing {{coverage_flags}} --coverage.reportsDirectory="$PWD/.local/coverage/landing" '--coverage.include=*.ts' '--coverage.include=src/**/*.ts' "$@"

# Test the documentation site: navigation, prerendered pages, search, links and routes.
[group('test')]
test-docs *args:
    {{node}} --test docs/prerender.test.ts "$@"

# Check the pinned production toolchain versions.
[group('test')]
check-production-toolchain *args:
    {{node}} scripts/tests/checks/check-production-toolchain.ts "$@"

# Build the contracts, typecheck, run just test and build the hosted wallet.
[group('test')]
check-local: setup-contracts build-contracts typecheck test build-web

# Browser suites (Playwright, apps/web)

# Run the wallet's default Playwright suite against the local fork stack.
[group('browser')]
test-e2e *args:
    npm --prefix apps/web run test:e2e -- "$@"

# Run the Playwright suite against vite preview of an isolated build (no chain or relayer).
[group('browser')]
test-preview *args:
    npm --prefix apps/web run test:preview -- "$@"

# Run the Playwright interaction suite.
[group('browser')]
test-ui *args:
    npm --prefix apps/web run test:ui -- "$@"

# The hash-based prover in Chromium under vite dev and vite preview (cross-origin isolation, threads).
[group('browser')]
test-stark-prover *args: build-sdk
    npm --prefix apps/web run test:stark-prover -- "$@"

# Solidity

# Check the contracts' formatting with forge fmt.
[group('contracts')]
format-solidity-check *args:
    forge fmt --root seal-pool/packages/contracts --check "$@"

# Lint the contracts with solhint (config/solhint.json).
[group('contracts')]
lint-solidity *args:
    solhint --config config/solhint.json --ignore-path config/solhintignore 'seal-pool/packages/contracts/src/contracts/**/*.sol' --max-warnings 0 "$@"

# Run the Solidity suites (test/seal: verifiers, hasher, pool, adapters, invariants).
[group('contracts')]
test-contracts *args: setup-contracts
    cd seal-pool/packages/contracts && forge test --match-path 'test/seal/*' "$@"

# Run the entire suite with a pinned Ethereum fork and fresh CLI and browser proofs (ETH_RPC_URL).
[group('contracts')]
test-contracts-release block seed='0x145': setup-contracts
    scripts/hash-based/test-contracts-release.sh "$@"

# Run the Solidity suites without the invariant campaigns.
[group('contracts')]
test-contracts-unit *args: setup-contracts
    cd seal-pool/packages/contracts && forge test --match-path 'test/seal/*.t.sol' --no-match-path 'test/seal/*Invariant.t.sol' "$@"

# Run the invariant campaigns with the longer security profile.
[group('contracts')]
test-contracts-invariants *args: setup-contracts
    FOUNDRY_PROFILE=security forge test --root seal-pool/packages/contracts --match-path 'test/seal/*Invariant.t.sol' "$@"

# Compare the batch fixture's slot decisions, leaf growth, credits and transfers with Lean.
[group('contracts')]
test-batch-payouts: setup-contracts formally-verify
    #!/usr/bin/env bash
    set -euo pipefail
    trace=$(mktemp)
    trap 'rm -f "$trace"' EXIT
    contracts="$PWD/seal-pool/packages/contracts"
    forge test --threads 1 --root "$contracts" --match-contract '^SealPoolBatchTest$' \
        --match-test '^test_(grouped|skipped)_batch_payouts' --color never -vv | tee "$trace"
    cd formal-verification/hash-based
    lake env lean --run evidence/CheckBatchPayout.lean "$contracts/test/fixtures/seal/batch/batch.json" "$trace"

# Show unfiltered compiler diagnostics against config/solc-warning-exceptions.json.
[group('contracts')]
test-contracts-warnings *args: setup-contracts
    {{node}} scripts/tests/checks/check-solc-warnings.ts "$@"

# Check statement-level exceptions with Forge 1.11.0. Pass its executable if 1.5.1 is on PATH.
[group('contracts')]
test-contracts-lints forge='forge': setup-contracts
    {{node}} scripts/tests/checks/check-forge-lints.ts "$1"

# Run the adapter suite on a mainnet fork (ETH_RPC_URL).
[group('contracts')]
test-intents-fork *args:
    forge test --root seal-pool/packages/contracts --match-contract '^AdaptersForkTest$' "$@"

# Run Slither and fail on high or medium findings missing from config/slither-reviewed.json.
[group('contracts')]
audit-contracts *args: setup-contracts
    {{node}} scripts/tests/checks/check-slither.ts "$@"

# Hash-based stack (crates/). Its recipes run cargo from crates/ to use crates/rust-toolchain.toml.

# Compare Poseidon1 compression, tree sponges and transcript draws with a dense reference.
[group('prover')]
test-poseidon1-constructions:
    #!/usr/bin/env bash
    set -euo pipefail
    # Run the test against committed sources without writing into the frozen crates.
    review=$(mktemp -d)
    trap 'rm -rf "$review"' EXIT
    git archive HEAD -- crates vendor | tar -x -C "$review"
    cp scripts/hash-based/poseidon1_constructions.rs "$review/crates/seal-agg/tests/"
    cd "$review/crates"
    CARGO_PROFILE_TEST_DEBUG=0 CARGO_PROFILE_TEST_OPT_LEVEL=0 cargo test --locked -p seal-agg --test poseidon1_constructions

# Exceptions are scoped to one file each. Also: seeds only in fixtures, OS randomness, the
# verifier's dependencies, EIP-170.
[doc('Audit the hash-based stack: no elliptic curves or pairings in the proof system or the pool.')]
[group('prover')]
audit-pool: setup-contracts
    scripts/hash-based/audit.sh

# Regenerate the hash-based verifiers and vectors and fail if they differ from the committed files,
# or if the ABIs in seal-pool/packages/sdk/src/abi differ from the forge build (just export-abis).
[doc('Fail if the generated verifiers, vectors or SDK ABIs differ from the committed files.')]
[group('prover')]
check-generated: generate-verifiers build-contracts
    {{node}} scripts/build/export-abis.ts --check
    git diff --exit-code -- \
      seal-pool/packages/contracts/src/contracts/seal/verifiers/Poseidon1KB16.sol \
      seal-pool/packages/contracts/src/contracts/seal/verifiers/generated \
      seal-pool/packages/contracts/test/fixtures/seal/poseidon1.json \
      seal-pool/packages/contracts/test/fixtures/seal/domains.json \
      docs/hash-based/SPEC.md \
      crates/seal-core/testdata/sdk-vectors.json \
      seal-pool/packages/contracts/src/contracts/seal/verifiers/TransactVerifierP100T.sol \
      seal-pool/packages/contracts/src/contracts/seal/verifiers/TransactConstraintsP100T.sol \
      seal-pool/packages/contracts/src/contracts/seal/verifiers/RootVerifierTransact16P100.sol \
      seal-pool/packages/contracts/src/contracts/seal/verifiers/ConsolidateVerifierP100T.sol \
      seal-pool/packages/contracts/src/contracts/seal/verifiers/ConsolidateConstraintsP100T.sol

# Reconstruct p3-recursion from Cargo's pinned Git objects and compare all vendored files.
[group('prover')]
check-recursion-vendor:
    python3 -B scripts/hash-based/test_recursion_vendor.py

# Check all three vendor patches and the native and browser dependency graphs.
[group('prover')]
check-prover-vendor: check-recursion-vendor
    python3 -B scripts/hash-based/test_prover_vendor.py

# Compare all six root interpreter programs to scalar arithmetic. Use SEAL_TEST_SEED to replay.
[group('prover')]
test-root-arithmetic:
    python3 scripts/tests/checks/root-arithmetic.py

# Check hash-based circuit soundness and zero-knowledge theorems with the pinned ArkLib dependencies.
[group('prover')]
formally-verify-stark-arklib:
    cd formal-verification/hash-based/arklib && lake build
    cd formal-verification/hash-based/arklib && lake env lean --run ./CheckCompressedProofs.lean ../../../seal-pool/packages/contracts/test/fixtures/seal

# Compare Lean's FRI index blocks with the compiled verifier runtimes.
[group('prover')]
check-compiled-index: build-contracts
    python3 -B scripts/hash-based/compiled_reversal.py

# Check the pinned hash-based browser prover (releases/prover/seal-wasm) against its manifest and sources.
[group('prover')]
check-stark-prover:
    {{node}} scripts/build/release-stark-prover.ts --check

# rustfmt; clippy natively, for the relayer's verifier and hashes alone and for wasm32; forge with
# --deny notes (src/contracts/seal and their suites in test/seal).
[doc('Fail on any Rust warning or any compiler warning or lint note in the hash-based contracts.')]
[group('prover')]
lint-crates: setup-contracts
    cd crates && cargo fmt --check
    cd crates && cargo clippy --release --locked --all-targets -- -D warnings
    cd crates && cargo clippy --release --locked -p seal-core --no-default-features --features verifier --lib --test verify -- -D warnings
    cd crates && cargo clippy --release --locked -p seal-core --no-default-features --features hash --lib --test hash -- -D warnings
    cd crates && cargo clippy --release --locked -p seal-wasm --target wasm32-unknown-unknown -- -D warnings
    cd seal-pool/packages/contracts && forge build --force --deny notes src/contracts/seal test/seal

# Also the relayer's native verifier and hashes alone (seal-core --features verifier, hash).
[doc('Run the Rust tests of crates/ (release).')]
[group('prover')]
test-crates-rust *args:
    cd crates && cargo test --release --locked "$@"
    cd crates && cargo test --release --locked -p seal-core --no-default-features --features verifier --test verify
    cd crates && cargo test --release --locked -p seal-core --no-default-features --features hash --test hash

# Lint, Rust, Solidity, memo formats, demos, the WASM prover under Node, the audit, the Lean model.
[doc("Run all hash-based checks except the Anvil end to end (hash-based-seal's `make test`).")]
[group('prover')]
test-crates: lint-crates test-crates-rust test-contracts test-memo demo-transact demo-consolidate test-prover-wasm audit-pool formally-verify

# Memo formats (clients/memo, Node 22): the envelope and the hint against seal-pool-mono's vectors.
[group('prover')]
test-memo:
    cd clients/memo && { [ -d node_modules ] || npm ci --ignore-scripts --no-audit --no-fund; } && npm test

# Then pack @seal-pool/prover and import it by name.
[doc('Prove a transfer and a consolidation with the WASM prover under Node and verify both in forge.')]
[group('prover')]
test-prover-wasm: setup-contracts
    scripts/hash-based/test-wasm.sh
    scripts/hash-based/wasm-package.sh

[doc('Verify the wallet’s pinned prover and submit fresh transfer and consolidation proofs to the compiled EVM verifiers.')]
[group('prover')]
test-release-prover: setup-contracts
    scripts/hash-based/test-wasm.sh --release

# BROWSERS="chromium" narrows it.
[doc('Prove in Chromium, Firefox and WebKit (Playwright) with the browser prover and settle on Anvil.')]
[group('prover')]
hb-test-prover-browser: setup-contracts
    scripts/hash-based/e2e-browser.sh

# Deposits, sponsored deposit, transfer, relayed withdraw, Aave yield, intent, RFQ,
# consolidation, recovery (deposit hints of a direct and a sponsored deposit and a swept deposit
# address included) and replays.
[doc('Run the hash-based pool end to end on Anvil with the real verifiers.')]
[group('prover')]
test-pool-e2e: setup-contracts
    scripts/hash-based/e2e.sh

# One 16-slot aggregation (about 4.4 GB with --scratch off, or E2E_SCRATCH=DIR).
[doc('Settle a batch of 8 withdrawals on Anvil in the four transactions of BatchSettlement.')]
[group('prover')]
test-pool-e2e-batch: setup-contracts
    scripts/hash-based/e2e-batch.sh

# Compare 20 and 22 root queries on the same client proofs. Pass active slot counts, e.g. 16 7.
[group('prover')]
review-v1-root *counts:
    benchmarks/v1-root22/review.sh "$@"

# Mainnet-fork suites. They use ETHEREUM_MAINNET_RPC, else the Ethereum profile's public RPC.

# Deploy the hash-based stack on an Anvil mainnet fork, list its positions, check sizes and gas.
[group('fork')]
test-seal-fork *args: build-sdk build-contracts
    {{node}} scripts/tests/integration/seal-pool-fork.ts "$@"

# Reconcile a wallet push and a one-signature USDC checkout using the CLI and real relayer.
[group('fork')]
test-seal-payments-fork *args: build-sdk build-contracts
    cargo +1.94.1 build --release --locked --manifest-path seal-cli/Cargo.toml
    {{node}} scripts/tests/integration/seal-payments-fork.ts "$@"

# Run both production profiles with fresh proofs and the actual Safe, Aave and Uniswap contracts.
[group('fork')]
test-aave-forks network="both" *args: build-contracts build-stark-cli
    #!/usr/bin/env bash
    set -euo pipefail
    umask 077
    case "$1" in
      both) networks=(ethereum base) ;;
      ethereum|base) networks=("$1") ;;
      *) echo "Expected ethereum, base or both" >&2; exit 2 ;;
    esac
    shift
    mkdir -p .local/hash-based
    # Match the physical path Foundry uses for its write permissions, even through a symlink.
    work=$(mktemp -d "$(pwd -P)/.local/hash-based/aave-forks.XXXXXXXX")
    trap 'rm -rf "$work"' EXIT
    export SEAL_AAVE_WORK="$work"
    prover_dir=$(cd crates && cd "${CARGO_TARGET_DIR:-target}/release" && pwd)
    ln -s "$prover_dir/seal-stark" "$work/seal-stark"
    # Use the deployer's pinned artifacts, including the right optimizer profile for each creation.
    {{node}} --input-type=module <<'JS'
    import { writeFileSync } from "node:fs";
    import { readEthereumCreations } from "./scripts/lib/ethereum-creations.ts";
    for (const [name, { bytecode }] of await readEthereumCreations(process.cwd()))
      writeFileSync(process.env.SEAL_AAVE_WORK + "/" + name, bytecode.object);
    JS
    cd seal-pool/packages/contracts
    status=0
    for network in "${networks[@]}"; do
      echo "Running Aave fork tests on $network"
      SEAL_AAVE_CHAIN="$network" forge test --ffi --isolate --threads 1 \
        --match-path test/fork/AaveProductionFork.t.sol "$@" || status=1
    done
    exit "$status"

# Exercise the production CLI on an isolated Ethereum or Base fork, including recovery and activation.
[group('fork')]
test-production-deployment network *args: build-sdk build-contracts
    {{node}} scripts/tests/integration/production-deployment.ts "$@"

# Rehearse a Sepolia deploy, restart, local reorg and withdrawals on Anvil. Use --block N to repeat an origin.
[group('fork')]
test-sepolia-fork *args: build-sdk build-contracts
    {{node}} scripts/tests/integration/sepolia-aave-fork.ts "$@"

# Replay the completed Sepolia rehearsal offline with Geth's evm t8n and a read-only Sepolia origin.
[group('fork')]
test-sepolia-amsterdam:
    @just --quiet build-sdk >&2
    @{{node}} scripts/tests/integration/sepolia-amsterdam.ts

# The relayer on the hash-based pool, as `just dev-fork --maker off` starts it: relayed transfer,
# claim, withdrawal and consolidation with real proofs, the keeper, the memo store, and a recovery
# from the words and the relayer's history.
[doc('Run the relayer on the hash-based pool on an Anvil mainnet fork with real proofs.')]
[group('fork')]
test-relayer-fork *args: build-sdk build-contracts
    {{node}} scripts/tests/integration/relayer-seal-fork.ts "$@"

# Measure mixed withdrawals through the profitable batch route. Requires an Ethereum archive RPC.
[group('fork')]
test-mixed-batches *args: build-sdk build-contracts build-stark-cli check-stark-prover
    {{node}} scripts/tests/integration/ethereum-mixed-batches.ts "$@"

# Use the exact service and prover files in a directory, without rebuilding either.
[group('fork')]
qualify-mixed-batches binaries *args: build-sdk build-contracts check-stark-prover
    {{node}} scripts/tests/integration/ethereum-mixed-batches.ts --binaries "$@"

# SEAL-funded margin versus a fresh wallet, real proofs on an Ethereum fork.
[group('fork')]
test-pool-margin-fork: build-sdk build-contracts
    {{node}} scripts/tests/integration/pool-margin-fork.ts

# Exercise the wallet and SEAL margin and looped yield flows on a local Ethereum or Base fork.
[group('fork')]
test-margin-ui-fork network: build-sdk build-contracts
    {{node}} scripts/tests/integration/margin-ui-fork.ts {{network}}

# Account statements (key proofs, PDF, verification, tampering) on an Anvil mainnet fork, real proofs.
[group('fork')]
test-statement-fork *args: build-sdk build-contracts
    {{node}} scripts/tests/integration/statement-fork.ts "$@"

# The SDK's hash-based PositionWallet (@seal-pool/sdk/stark) on an Anvil mainnet fork, real proofs.
[group('fork')]
test-stark-sdk *args: build-sdk build-contracts
    {{node}} scripts/tests/integration/stark-sdk-fork.ts "$@"

# Relayer (intent-service-rs) and account CLI (seal-cli). Both build with the stable 1.94.1
# toolchain, as the relayer's launcher does.

# Run the relayer's Rust tests.
[group('relayer')]
test-intent-service *args:
    cargo +1.94.1 test --locked --manifest-path intent-service-rs/Cargo.toml "$@"

# Type-check the local relayer launcher, build the release relayer and run its Rust tests.
[group('relayer')]
test-relayer *args: build-sdk
    tsc -p scripts/tsconfig.relayer.json
    cargo +1.94.1 build --release --locked --manifest-path intent-service-rs/Cargo.toml
    cargo +1.94.1 test --locked --manifest-path intent-service-rs/Cargo.toml "$@"

# Run the relayer's PostgreSQL delivery tests (ignored by default).
[group('relayer')]
test-relayer-delivery *args:
    cargo +1.94.1 test --locked --manifest-path intent-service-rs/Cargo.toml -- --ignored storage::delivery runtime::archive "$@"

# Run the relayer's direct-mode tests.
[group('relayer')]
test-relayer-direct *args:
    cargo +1.94.1 test --locked --manifest-path intent-service-rs/Cargo.toml direct "$@"

# The account CLI (seal-cli, binary `seal`) on the hash-based stack: rustfmt, clippy, its unit tests
# and its Anvil suite (deposit, payments, refund, consolidation, recovery, RFQ, intents, fees)
# against the hash-based contracts.
[doc('Lint and test the account CLI, against Anvil with the hash-based contracts.')]
[group('relayer')]
test-seal-cli *args: build-contracts
    cargo +1.94.1 fmt --check --manifest-path seal-cli/Cargo.toml
    cargo +1.94.1 clippy --locked --all-targets --manifest-path seal-cli/Cargo.toml -- -D warnings
    cargo +1.94.1 test --locked --manifest-path seal-cli/Cargo.toml "$@"
