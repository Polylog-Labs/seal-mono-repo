#!/usr/bin/env bash
# Compare one native batch client proof. This does not build a root certificate.
set -euo pipefail
cd "$(dirname "$0")"
repo=$(git rev-parse --show-toplevel)
base=64827ac5d7a8d528ac2e086a8aa31c9701b52cda
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
case "${1:-client}" in
  client) example=client_measure; prefix=client ;;
  recursive) example=recursive_measure; prefix=recursive-slot ;;
  *) echo "Usage: $0 [client|recursive]" >&2; exit 2 ;;
esac
out=${RESULT_DIR:-$(mktemp -d)}
mkdir -p "$out"
out=$(realpath "$out")
echo "Writing results under $out"
export CARGO_BUILD_JOBS=1 RAYON_NUM_THREADS=1 MALLOC_ARENA_MAX=2
git -C "$repo" archive "$base" crates vendor | tar -x -C "$work"
mkdir -p "$work/crates/seal-agg/examples"
source_file="crates/seal-agg/examples/$example.rs"
if [[ $prefix == recursive-slot ]]; then
  # The earlier backend supplied siblings as private permutation data.
  sed -e 's@use seal_agg::blake3::Blake3;@use seal_agg::cfg::PERM_CFG;@' \
    -e 's@::<32, 16, _>::new_d5(Blake3)@::<16, 8, _>::new_d5(PERM_CFG)@' \
    -e '/private.extend(backend.additional_private_inputs/d' \
    -e 's/let mut private/let private/' "$repo/$source_file" > "$work/$source_file"
else
  cp "$repo/$source_file" "$work/$source_file"
fi
for impl in baseline b3; do
  dir="$out/$prefix-$impl"
  mkdir "$dir"
  src=$work
  if [[ $impl == b3 ]]; then src=$repo; fi
  (
    cd "$src/crates"
    cargo build --release --locked -p seal-agg --example "$example"
    target=$(cargo metadata --no-deps --format-version 1 --locked | python3 -c 'import json,sys; print(json.load(sys.stdin)["target_directory"])')
    /usr/bin/time -v -o "$dir/measure.time" "$target/release/examples/$example" | tee "$dir/measure.log"
  )
done
python3 -B report.py "$out" "$prefix"
