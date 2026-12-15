#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
for trial in 1 2 3; do
  cargo run --release --locked --bin compare > "$out/cpu-$trial.txt"
done
export RESULT="$out/cpu-1.txt"
python3 -B evm.py | tee "$out/evm.txt"
python3 -B summarize.py "$out"
if [[ -n "${SAVE_RESULTS:-}" ]]; then
  mkdir -p "$SAVE_RESULTS"
  cp "$out"/*.txt "$SAVE_RESULTS"
fi
