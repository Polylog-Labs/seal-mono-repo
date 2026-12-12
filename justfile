set positional-arguments

node := "node --experimental-strip-types"
export PATH := justfile_directory() / "node_modules/.bin" + ":" + env("PATH")

# Recipes by area: build.just (sites, SDK, contracts, prover), test.just (checks and suites),
# operations.just (relayer, release, mirror, demos). `just --list` shows them by group.
import 'scripts/just/build.just'
import 'scripts/just/test.just'
import 'scripts/just/operations.just'

# Show everyday commands. Use just --list for individual checks and release tools.
[default]
help:
    @just --list --group workflow

# Install the locked JavaScript dependencies and build the browser workers.
[group('workflow')]
install *args:
    {{node}} scripts/build/link-workspace.ts
    npm --prefix config/npm ci "$@"

# Build the SDK, contracts, wallet, sites and Rust binaries.
[group('workflow')]
compile: build-contracts build-web build-landing build-docs build-stark-cli
    cargo +1.94.1 build --locked --manifest-path intent-service-rs/Cargo.toml
    cargo +1.94.1 build --locked --manifest-path seal-cli/Cargo.toml

# Run the repository, deployment, SDK, wallet, relayer, prover and contract suites.
[group('workflow')]
test: test-repository test-deploy test-sdk test-web test-intent-service test-contracts test-crates-rust check-stark-prover

# Run the TypeScript checks and unit tests available through manual CI.
[group('workflow')]
ci: lint-typescript typecheck test-repository test-sdk test-web

# Check the SealPool protocol model (formal-verification/hash-based) with its pinned Lean toolchain.
[group('workflow')]
formally-verify:
    cd formal-verification/hash-based && lake build

# Exercise the wallet and real relayer on a local mainnet fork. Accepts Playwright filters.
[group('workflow')]
full-e2e-test *args: build-sdk build-contracts
    {{node}} scripts/tests/integration/app-ui-e2e.ts "$@"

# Start the local wallet, Anvil mainnet fork and relayer. Ctrl-C stops everything.
[group('workflow')]
dev-fork *args: build-sdk build-contracts
    {{node}} scripts/dev/position-fork.ts "$@"

# List checks and sites affected by changes since a Git ref.
[group('workflow')]
affected base="HEAD":
    {{node}} scripts/ci/affected.ts --base "$1"

git_bolt_version := "1.2.1"

# Opt in to BLAKE3 history checks for this clone (Git 2.56+ and Rust stable).
[group('workflow')]
install-git-bolt:
    @git hook list -h 2>&1 | grep -q 'git hook list' || { echo 'git-bolt requires Git 2.56 or newer' >&2; exit 1; }
    @test "$(git rev-parse --is-shallow-repository)" = false || { echo 'git-bolt requires a full clone' >&2; exit 1; }
    cargo install git-bolt --locked --version '={{git_bolt_version}}'
    @test "$(git bolt --version)" = "git-bolt {{git_bolt_version}}" || { echo 'Check the git-bolt version on PATH' >&2; exit 1; }
    git bolt fsck --no-shallow
    git bolt enable --local

# Install the repository's pre-push hook.
[group('workflow')]
hooks:
    #!/bin/sh
    set -eu
    hooks="$(cd "$(git rev-parse --git-common-dir)" && pwd)/seal-hooks"
    mkdir -p "$hooks"
    git show origin/main:scripts/git-hooks/pre-push > "$hooks/pre-push.new"
    chmod 755 "$hooks/pre-push.new"
    mv "$hooks/pre-push.new" "$hooks/pre-push"
    git config core.hooksPath "$hooks"
