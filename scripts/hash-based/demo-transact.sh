#!/usr/bin/env bash
# Prove and verify a private transfer and a relayed withdraw of TransactAir<2, 3>:
#   1. `seal-stark demo-transact`: fresh keys, blinds, masks and salts (OS randomness), ZK P100T proofs
#      verified by Plonky3's verifier and by the flat Rust mirror of TransactVerifierP100T; a
#      changed ctx must be rejected by both.
#   2. forge: the fresh withdraw proof verified by TransactVerifierP100T in the EVM, with its gas.
# Options:
#   --no-evm    skip step 2 (no Foundry needed).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
EVM=1
while [ $# -gt 0 ]; do
  case "$1" in
    --no-evm) EVM=0; shift ;;
    *) echo "usage: $0 [--no-evm]" >&2; exit 2 ;;
  esac
done

OUT="$ROOT/.local/hash-based/demo-transact-proof.json"

mkdir -p "$ROOT/.local/hash-based"

echo "== building seal (release)"
(cd "$ROOT/crates" && cargo build --release --locked -q -p seal-stark-cli)

echo "== prove and verify (Rust)"
"${CARGO_TARGET_DIR:-$ROOT/crates/target}/release/seal-stark" demo-transact --out "$OUT"

if [ "$EVM" = 1 ]; then
  echo "== verify the withdraw proof in the EVM (forge, TransactVerifierP100T)"
  (cd "$ROOT/seal-pool/packages/contracts" && PQ3_TRANSACT_DEMO_PROOF="$OUT" forge test \
    --match-path test/seal/TransactVerifierP100T.t.sol \
    --match-contract 'TransactVerifierP100Test$' --match-test test_verify_demo_proof -vv \
    | grep -E 'fresh transact proof|PASS|FAIL|Suite result')
fi
echo "== demo passed"
