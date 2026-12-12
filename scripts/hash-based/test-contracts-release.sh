#!/usr/bin/env bash
# Run the full Forge suite with fresh proof fixtures and a pinned Ethereum fork.
set -euo pipefail
umask 077

if [[ $# != 2 || ! $1 =~ ^[1-9][0-9]*$ || ! $2 =~ ^0x[0-9a-fA-F]{1,64}$ ]]; then
  echo "usage: just test-contracts-release BLOCK [0xSEED]" >&2
  exit 2
fi
: "${ETH_RPC_URL:?Set ETH_RPC_URL to a read-only Ethereum archive endpoint}"
cd "$(dirname "$0")/../.."
mkdir -p .local/hash-based
run=$(mktemp -d "$PWD/.local/hash-based/contracts.XXXXXXXX")
trap 'rm -rf -- "$run"' EXIT

# test-wasm builds the locked CLI and verifies the wallet package against its pin.
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$PWD/crates/target}"
if [[ $CARGO_TARGET_DIR != /* ]]; then CARGO_TARGET_DIR="$PWD/$CARGO_TARGET_DIR"; fi
WASM_WORK="$run/browser" scripts/hash-based/test-wasm.sh --release
"$CARGO_TARGET_DIR/release/seal-stark" demo-transact --out "$run/demo.json"

export FORK_BLOCK="$1" PQ3_TRANSACT_DEMO_PROOF="$run/demo.json"
export SEAL_WASM_TRANSACT_PROOF="$run/browser/transact.json"
export SEAL_WASM_CONSOLIDATE_PROOF="$run/browser/consolidate.json"
echo "Forge on Ethereum block $FORK_BLOCK with fuzz seed $2"
cd seal-pool/packages/contracts
forge test --match-path 'test/seal/*' --threads 1 --fuzz-seed "$2" --color never | tee "$run/report"
grep -Eq '^Ran [1-9][0-9]* test suites .*: [1-9][0-9]* tests passed, 0 failed, 0 skipped ' "$run/report" || {
  echo "Expected a complete Forge run with no skipped tests" >&2
  exit 1
}
