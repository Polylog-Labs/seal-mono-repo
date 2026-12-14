#!/usr/bin/env bash
# Compare one native batch client proof. This does not build a root certificate.
set -euo pipefail
cd "$(dirname "$0")"
repo=$(git rev-parse --show-toplevel)
base=64827ac5d7a8d528ac2e086a8aa31c9701b52cda
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
out=${RESULT_DIR:-$(mktemp -d)}
mkdir -p "$out"
out=$(realpath "$out")
echo "Writing results under $out"
export CARGO_BUILD_JOBS=1 RAYON_NUM_THREADS=1 MALLOC_ARENA_MAX=2
git -C "$repo" archive "$base" crates vendor | tar -x -C "$work"
mkdir -p "$work/crates/seal-agg/examples"
cp "$repo/crates/seal-agg/examples/client_measure.rs" "$work/crates/seal-agg/examples/"
for impl in baseline b3; do
  dir="$out/client-$impl"
  mkdir "$dir"
  src=$work
  if [[ $impl == b3 ]]; then src=$repo; fi
  (
    cd "$src/crates"
    cargo build --release --locked -p seal-agg --example client_measure
    target=$(cargo metadata --no-deps --format-version 1 --locked | python3 -c 'import json,sys; print(json.load(sys.stdin)["target_directory"])')
    /usr/bin/time -v -o "$dir/measure.time" "$target/release/examples/client_measure" | tee "$dir/measure.log"
  )
done
python3 -B report.py "$out" client
