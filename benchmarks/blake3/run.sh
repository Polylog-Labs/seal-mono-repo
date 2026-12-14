#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
ref=3d2992d47ca48a023da9f20dd458d1dadc3ab895
export VECTORS="$out/vectors.json"
if [[ -n "${BLAKE3_VECTORS:-}" ]]; then
  cp "$BLAKE3_VECTORS" "$VECTORS"
else
  curl --fail --silent --show-error --location \
    "https://raw.githubusercontent.com/BLAKE3-team/BLAKE3/$ref/test_vectors/test_vectors.json" \
    --output "$VECTORS"
fi
echo "dcb91ea8accc77e6d6e632af7cdc1a99a9f3ae78cf648da595c7d064db32f624  $VECTORS" | sha256sum --check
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
