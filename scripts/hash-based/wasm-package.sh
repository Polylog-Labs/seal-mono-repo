#!/usr/bin/env bash
# The browser prover as the npm package @seal-pool/prover (seal/crates/wasm/js, docs/SPEC.md §7.1),
# from the two builds of `make wasm` (scripts/wasm.sh: work/wasm/pkg, work/wasm/pkg-threads):
#   1. copies them into the package directory (gitignored there), so that directory is the
#      package an npm workspace links;
#   2. packs it: work/wasm/seal-pool-prover-<version>.tgz;
#   3. installs the tarball into a scratch project (work/wasm/consumer) and runs
#      package-test.ts there, which imports every entry by the package name.
# Needs: Node >= 22 and npm; no network (the package has no runtime dependencies).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WASM="$ROOT/.local/hash-based/wasm"
PKG_DIR="$ROOT/crates/seal-wasm/js"
CONSUMER="$WASM/consumer"

for build in pkg pkg-threads; do
  [ -f "$WASM/$build/seal_wasm_bg.wasm" ] || { echo "missing $WASM/$build: run just hb-build-prover" >&2; exit 1; }
  rm -rf "${PKG_DIR:?}/$build"
  cp -R "$WASM/$build" "$PKG_DIR/$build"
  # wasm-pack's `*` .gitignore in each build would also keep the files out of the tarball.
  rm -f "$PKG_DIR/$build/.gitignore"
done
TGZ=$(cd "$PKG_DIR" && npm pack --silent --pack-destination "$WASM" | tail -1)
ls -l "$WASM/$TGZ"

rm -rf "$CONSUMER" && mkdir -p "$CONSUMER"
cat >"$CONSUMER/package.json" <<JSON
{ "name": "seal-prover-consumer", "private": true, "type": "module",
  "dependencies": { "@seal-pool/prover": "file:../$TGZ" } }
JSON
(cd "$CONSUMER" && npm install --offline --no-audit --no-fund --ignore-scripts --silent)
cp "$PKG_DIR/package-test.ts" "$CONSUMER/"
node --experimental-strip-types "$CONSUMER/package-test.ts"
