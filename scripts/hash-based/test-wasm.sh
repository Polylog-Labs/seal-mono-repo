#!/usr/bin/env bash
# The browser prover under Node (docs/SPEC.md §7): build the WASM package, or use --release
# to verify the pinned bytes shipped in the wallet. Make
# fresh notes with the CLI, prove a transfer (2 inputs, a private relayer fee note) and a
# consolidation (3 notes + 5 dummies) with WASM from JSON witnesses that name each input's path to
# the root (from a PoolTree, as the SDK sends them), prove the transfer a second time from the
# witness of every leaf to check the root and that masks and salts are fresh per call
# (docs/hash-based/ZK.md §10), prove it as a batch slot
# and check it with `seal-stark batch-check` (the relayer's admission check), check that
# `seal-stark transact --witness` and `seal-stark consolidate --witness` accept the same witnesses, and verify
# both WASM proofs with TransactVerifierP100T and ConsolidateVerifierP100T in forge
# (contracts/test/WasmProof.t.sol).
# Every key, blinding, mask and salt comes from OS randomness (crypto.getRandomValues in WASM).
# Needs: Rust toolchain with wasm32-unknown-unknown, wasm-pack, Node >= 20, Foundry, jq.
set -euo pipefail
umask 077

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
if [[ $# == 0 ]]; then
  WORK="${WASM_WORK:-$ROOT/.local/hash-based/test-wasm}"
  PKG="$ROOT/.local/hash-based/wasm/pkg"
  "$ROOT/scripts/hash-based/wasm.sh"
elif [[ $# == 1 && $1 == --release ]]; then
  WORK="${WASM_WORK:-$ROOT/.local/hash-based/test-release-wasm}"
  PKG="$ROOT/releases/prover/seal-wasm/pkg"
  node --experimental-strip-types "$ROOT/scripts/build/release-stark-prover.ts" --check
else
  echo "usage: test-wasm.sh [--release]" >&2
  exit 2
fi
# The proofs are checked by the verifiers only, so the ctx is arbitrary (not deployed).
CHAIN_ID=31337
POOL=0x00000000000000000000000000000000000e4001
TOKEN=0x00000000000000000000000000000000000e400a
EXPIRY=1800003600
E18=000000000000000000

rm -rf "$WORK" && mkdir -p "$WORK"
(cd "$ROOT/crates" && cargo build --release --locked -q -p seal-stark-cli)
CLI="${CARGO_TARGET_DIR:-$ROOT/crates/target}/release/seal-stark"

# note FILE SHARES [SAME_KEY_AS]: a funded note file; prints its commitment.
note() {
  "$CLI" note ${3:+--key "$3"} --out "$1" >/dev/null
  "$CLI" deposit --note "$1" --token "$TOKEN" --shares "$2" --out "$1" | jq -r .cm
}
A0=$(note "$WORK/a0.json" "1000$E18")
A1=$(note "$WORK/a1.json" "500$E18")
C0=$(note "$WORK/c0.json" "100$E18")
C1=$(note "$WORK/c1.json" "200$E18" "$WORK/c0.json")
C2=$(note "$WORK/c2.json" "300$E18" "$WORK/c0.json")
BOB_PRE=$("$CLI" note --out "$WORK/bob.json")
FEE_PRE=$("$CLI" note --out "$WORK/relayer-fee.json")
printf '0 %s %s %s %s %s\n' "$A0" "$A1" "$C0" "$C1" "$C2" >"$WORK/leaves.txt"
LEAVES=$(jq -R . "$WORK/leaves.txt" | jq -s .)
ctx() { jq -n --argjson c "$CHAIN_ID" --arg p "$POOL" --argjson e "$EXPIRY" '{chainId: $c, pool: $p, expiry: $e}'; }
jq -n --slurpfile a0 "$WORK/a0.json" --slurpfile a1 "$WORK/a1.json" --argjson l "$LEAVES" \
  --arg to "$BOB_PRE" --arg s "300$E18" --arg fp "$FEE_PRE" --arg fs "2$E18" --argjson ctx "$(ctx)" \
  '$ctx + {in: [$a0[0], $a1[0]], inIndex: [0, 1], leaves: $l, toPre: $to, toShares: $s, feePre: $fp, feeShares: $fs}' \
  >"$WORK/transact-witness.json"
jq -n --slurpfile c0 "$WORK/c0.json" --slurpfile c1 "$WORK/c1.json" --slurpfile c2 "$WORK/c2.json" \
  --argjson l "$LEAVES" --argjson ctx "$(ctx)" \
  '$ctx + {in: [$c0[0], $c1[0], $c2[0]], inIndex: [2, 3, 4], leaves: $l}' >"$WORK/consolidate-witness.json"

echo "== WASM under Node"
node --experimental-strip-types "$ROOT/crates/seal-wasm/js/node-test.ts" "$PKG" "$WORK/transact-witness.json" \
  "$WORK/consolidate-witness.json" "$WORK"

echo "== the CLI takes the same witnesses"
"$CLI" transact --witness "$WORK/transact-witness.json" --out "$WORK/cli-transact.json"
"$CLI" transact --witness "$WORK/transact-paths-witness.json" --out "$WORK/cli-transact-paths.json"
"$CLI" consolidate --witness "$WORK/consolidate-witness.json" --merged-out "$WORK/cli-merged.json" \
  --out "$WORK/cli-consolidate.json"
for k in root position; do
  for f in cli-transact cli-transact-paths; do
    [ "$(jq -r .$k "$WORK/$f.json")" = "$(jq -r .$k "$WORK/transact.json")" ] || { echo "FAIL: $k differs ($f)"; exit 1; }
  done
done

echo "== the relayer's admission check reads the WASM batch slot"
"$CLI" batch-check --proof "$WORK/transact-batch.proof" --chain-id "$CHAIN_ID" --pool "$POOL" \
  --expiry "$EXPIRY" --token "$TOKEN" --fee-pre "$FEE_PRE" --fee-shares "2$E18"

echo "== verify the WASM proofs in the EVM (forge: TransactVerifierP100T, ConsolidateVerifierP100T)"
(cd "$ROOT/seal-pool/packages/contracts" && SEAL_WASM_TRANSACT_PROOF="$WORK/transact.json" \
  SEAL_WASM_CONSOLIDATE_PROOF="$WORK/consolidate.json" forge test --match-path test/seal/WasmProof.t.sol -vv \
  | tee "$WORK/forge.log" | grep -E 'wasm .* proof|PASS|FAIL|Suite result')
grep -q '2 passed; 0 failed; 0 skipped' "$WORK/forge.log" || { echo "FAIL: forge"; exit 1; }
echo "== wasm test passed"
