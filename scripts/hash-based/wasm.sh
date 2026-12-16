#!/usr/bin/env bash
# Builds the browser prover (seal/crates/wasm, docs/SPEC.md §7) with wasm-pack, two packages:
#   work/wasm/pkg          single-threaded (Node, and pages that are not cross-origin isolated);
#   work/wasm/pkg-threads  multi-threaded: feature `threads` (Plonky3 `parallel` on a
#                          wasm-bindgen-rayon pool), built with +atomics,+bulk-memory and
#                          build-std (needs the rust-src component), for cross-origin isolated
#                          pages (COOP same-origin, COEP require-corp).
# Each is an ES module (`--target web`; the single-threaded one also loads in Node with initSync)
# with the .wasm and the TypeScript declarations (with seal/crates/wasm/js/types.d.ts).
# SEAL_WASM_RUSTFLAGS adds rustflags to both builds (the release pin remaps the builder's paths).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
command -v wasm-pack >/dev/null || { echo "wasm-pack not found (https://rustwasm.github.io/wasm-pack/)" >&2; exit 1; }
TARGET="${CARGO_TARGET_DIR:-$ROOT/crates/target}"
# Shared memory needs a maximum: 4 GiB, all of wasm32.
MAX_MEMORY=4294967296
# A shared, imported memory and the TLS exports wasm-bindgen's thread transform needs (this
# nightly's lld no longer implies them from +atomics).
LINK="-C link-arg=--shared-memory -C link-arg=--import-memory -C link-arg=--max-memory=$MAX_MEMORY"
LINK="$LINK -C link-arg=--export=__wasm_init_tls -C link-arg=--export=__tls_size"
LINK="$LINK -C link-arg=--export=__tls_align -C link-arg=--export=__tls_base"
# WASM SIMD (Chrome 91, Firefox 89, Safari 16.4): p3-keccak's two-lane Keccak-f kernel and LLVM
# autovectorization, in both builds. There is no non-SIMD build.
EXTRA="-C target-feature=+simd128 ${SEAL_WASM_RUSTFLAGS:-}"
cd "$ROOT/crates/seal-wasm"
CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS="$EXTRA" \
  wasm-pack build --release --target web --no-pack --out-dir "$ROOT/.local/hash-based/wasm/pkg" -- --locked
# Other rustflags and build-std: its own target directory, so the two builds stay cached.
CARGO_TARGET_DIR="$TARGET/wasm-threads" \
  CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS="-C target-feature=+atomics,+bulk-memory $LINK $EXTRA" \
  wasm-pack build --release --target web --no-pack --out-dir "$ROOT/.local/hash-based/wasm/pkg-threads" \
  -- --locked --features threads -Z build-std=panic_abort,std
# wasm-bindgen-rayon's worker imports the package as '../../..' (a bundler's package
# resolution); point it at the module so any static server works.
sed -i.bak "s|import('../../..')|import('../../../seal_wasm.js')|" "$ROOT"/.local/hash-based/wasm/pkg-threads/snippets/wasm-bindgen-rayon-*/src/workerHelpers.js
rm -f "$ROOT"/.local/hash-based/wasm/pkg-threads/snippets/wasm-bindgen-rayon-*/src/workerHelpers.js.bak
grep -q "import('../../../seal_wasm.js')" "$ROOT"/.local/hash-based/wasm/pkg-threads/snippets/wasm-bindgen-rayon-*/src/workerHelpers.js
ls -l "$ROOT/.local/hash-based/wasm/pkg/seal_wasm_bg.wasm" "$ROOT/.local/hash-based/wasm/pkg-threads/seal_wasm_bg.wasm"
