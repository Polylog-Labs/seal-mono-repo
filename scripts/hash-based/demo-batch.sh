#!/usr/bin/env bash
# The batch path in the terminal (`seal-stark demo-batch`, docs/SPEC.md §B), all local and synthetic
# (no chain):
#   1. 2–16 wallets each prove a TransactAir<2, 3> client proof (transfers, relayed withdrawals,
#      relayed transfers with a private fee note), OS randomness for masks and salts;
#   2. the aggregator builds its layer circuits and aggregates the active and padded slots into one root proof,
#      shown live per layer (L1..L3, K, W, R);
#   3. the root proof is verified natively and by the flat EVM verifier, and its key is checked
#      against the committed verifier key for the selected capacity.
# Arguments go to `seal-stark demo-batch` (--count N, --slots N, --seed N, --out DIR; default work/demo-batch).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="$ROOT/.local/hash-based/demo-batch"
slots=16
params=p100
flags=("$@")
for ((i=0; i < ${#flags[@]}; i++)); do
  case "${flags[i]}" in
    --slots) slots=${flags[i+1]:-} ;;
    --params) params=${flags[i+1]:-} ;;
  esac
done

echo "== building seal-stark (release)"
(cd "$ROOT/crates" && cargo build --release --locked -q -p seal-stark-cli) # crates/rust-toolchain.toml applies from crates/
CLI="${CARGO_TARGET_DIR:-$ROOT/crates/target}/release/seal-stark"
mkdir -p "$OUT"
echo "== seal-stark demo-batch"
echo

# Flags given first win (`seal-stark` takes the first value of a flag).
args=("$@" --out "$OUT" --threads 4)
if [[ "$params" = p100 ]]; then
  case "$slots" in
    8) args+=(--key "$ROOT/crates/seal-agg/testdata/batch8/root.key") ;;
    16) args+=(--key "$ROOT/seal-pool/packages/contracts/test/fixtures/seal/batch/root16.key") ;;
  esac
fi
if [ "$(uname)" = Darwin ] && [ -x /usr/bin/time ]; then
  # /usr/bin/time -l reports the peak memory footprint (swapped and compressed pages included).
  TIMES="$(mktemp)"
  trap 'rm -f "$TIMES"' EXIT
  if ! /usr/bin/time -l "$CLI" demo-batch "${args[@]}" 2>"$TIMES"; then
    grep -vE '^ +[0-9]+ +[a-z]' "$TIMES" >&2 || true
    exit 1
  fi
  awk '/peak memory footprint/ { printf "  Peak memory  %.1f GiB footprint (/usr/bin/time -l; swapped and compressed pages included)\n", $1 / 2^30 }' "$TIMES"
else
  "$CLI" demo-batch "${args[@]}"
fi
