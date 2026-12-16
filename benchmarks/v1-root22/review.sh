#!/usr/bin/env bash
# Compare the frozen release and a 22-query root on two fresh local Anvil chains.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
base=$PWD
review="$base/benchmarks/v1-root22"
contracts=seal-pool/packages/contracts
batch="$contracts/test/fixtures/seal/batch"
if [ "$#" = 0 ]; then set -- 16; fi
for n in "$@"; do
  [[ "$n" =~ ^([1-9]|1[0-6])$ ]] || { echo "Expected active counts from 1 to 16" >&2; exit 1; }
done
if [ -n "${V1_MIXED_BLOCK:-}" ]; then
  [[ "$V1_MIXED_BLOCK" =~ ^[0-9]+$ ]] || { echo "Expected an Ethereum block number" >&2; exit 1; }
  : "${ETHEREUM_MAINNET_RPC:?Set an archive RPC to run the local fork}"
fi
git diff --quiet HEAD -- . || { echo "Run from a clean checkout" >&2; exit 1; }
just check-launch-freeze
just check-stark-prover
just setup-contracts
echo "Reviewing $(git rev-parse HEAD)"
# Match the canonical paths used by the relayer setup tests on macOS.
export TMPDIR
TMPDIR=$(cd "${TMPDIR:-/tmp}" && pwd -P)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
trial="$work/candidate"
mkdir -p "$trial/.local" "$work/scratch"
git archive HEAD | tar -x -C "$trial"
# Keep tool outputs and every change of profile in the temporary tree.
unset CARGO_TARGET_DIR SEAL_STARK_BIN E2E_CLIENTS
export E2E_THREADS="${E2E_THREADS:-2}" E2E_SCRATCH="$work/scratch" E2E_RELEASE=1
export SEAL_LAZY_LDE_LAYERS="${SEAL_LAZY_LDE_LAYERS:-large}"
export ROOT20="$base/$batch/root16.key" ROOT22="$trial/$batch/root16.key"
(
  cd "$trial"
  GIT_CEILING_DIRECTORIES="$work" git apply --no-index "$review/profile.patch"
  ln -s "$base/.local/solidity-deps" .local/solidity-deps
  # Workspace links must resolve to the SDK and workers in the temporary tree.
  just install --prefer-offline --no-audit --no-fund
  test "$(realpath node_modules/@seal-pool/sdk)" = "$(realpath seal-pool/packages/sdk)"
  just check-stark-prover
  just build-stark-cli
  cli=crates/target/release/seal-stark
  # Generate a new key from the recursive tower and a matching eight-active fixture.
  "$cli" batch-fixture-transact --slots 16 --out "$work/fixture" --threads "$E2E_THREADS" \
    --chain-id "$(jq -er .chainId "$batch/batch.json")" --pool "$(jq -er .pool "$batch/batch.json")" \
    --scratch "$E2E_SCRATCH"
  cp "$work/fixture/root.key" "$ROOT22"
  python3 - "$ROOT20" "$ROOT22" <<'PYTHON'
import hashlib
from pathlib import Path
import sys

for path, queries, expected in [
    (sys.argv[1], 20, "d02c4f8abedbe7cdde22bedc8b9ad964a42c8ba6ffee5e9afc41e1d947291236"),
    (sys.argv[2], 22, "2075d140297262e3a91f3087c68ba8fbdd9b81089a857e382a53201ea521bb00"),
]:
    digest = hashlib.sha256(Path(path).read_bytes()).hexdigest()
    print(f"{queries} queries, root key SHA-256 {digest}")
    if digest != expected:
        sys.exit(f"Unexpected root key for {queries} queries")
PYTHON
  cp "$work/fixture/"{batch.json,root.calldata} "$batch/"
  cp "$work/fixture/"root.{prefix,inputs,fri} "$batch/paths/"
  "$cli" gen-sol-root --key "$ROOT22" --out "$contracts/src/contracts/seal/verifiers" \
    --name RootTransact16P100 --paths 1
  # Rebuild the synthetic mirror fixtures with the new key and the pinned WASM.
  node --experimental-strip-types intent-service-rs/tests/make-release-vectors.ts
  node --experimental-strip-types --test scripts/tests/unit/release-manifest.test.ts
  just test-intent-service --bin seal-intent-service runtime::mirror::release::tests
  cp "$review/model.rs" crates/seal-agg/tests/v1_root.rs
  (cd crates && cargo test --release --locked -p seal-agg --test v1_root -- --nocapture)
  just build-contracts
  just test-root-arithmetic
  python3 -B scripts/hash-based/compiled_reversal.py
  node --experimental-strip-types scripts/build/export-abis.ts --check
  just test-contracts --match-contract '^(BatchStatementBudgetTest|CompactOpeningTest|RootPaths16Test|SealPoolBatchTest)$'
  if [ "${V1_LEAN:-0}" = 1 ]; then
    just formally-verify
    (cd formal-verification/hash-based/arklib && lake exe cache get)
    just formally-verify-stark-arklib
  fi
)
just build-stark-cli

rehearse() (
  cd "$1"
  export E2E_WORK="$2" E2E_SLOTS="$3" E2E_CLIENTS="$4"
  SEAL_STARK_BIN="$PWD/crates/target/release/seal-stark" scripts/hash-based/e2e-batch.sh
  export SEAL_BATCH_REHEARSAL="$E2E_WORK"
  cargo +1.94.1 test --locked --manifest-path intent-service-rs/Cargo.toml --bin seal-intent-service \
    -- --ignored --exact batch::tests::batch_calls_match_mined_calldata | tee "$E2E_WORK/encoder.log"
  grep -q '1 passed' "$E2E_WORK/encoder.log"
)

for n in "$@"; do
  pair=$(mktemp -d "$work/pair.XXXXXX")
  rehearse "$base" "$pair/20" "$n" ""
  rehearse "$trial" "$pair/22" "$n" "$pair/20"
  python3 - "$pair" "$n" <<'PY'
from pathlib import Path
import sys

pair, active = Path(sys.argv[1]), int(sys.argv[2])
totals = []
for queries, prefix in [(20, 80652), (22, 86180)]:
    run = pair / str(queries)
    if (run / "batch/root.prefix").stat().st_size != prefix:
        sys.exit(f"Unexpected proof prefix for {queries} queries")
    calls = ("inputs", "fri", "certify", "settle")
    gas = [int((run / (call + ".gas")).read_text()) for call in calls]
    calldata = sum(len(bytes.fromhex((run / (call + ".calldata")).read_text().strip()[2:])) for call in calls)
    size = int((run / "runtime.bytes").read_text())
    if not (0 < min(gas) <= max(gas) < 2**24 and 0 < size <= 24576):
        sys.exit("Contract size or transaction gas outside rehearsal limits")
    if sum(gas) != int((run / "batch-gas.txt").read_text()):
        sys.exit("Invalid batch measurement")
    totals.append(sum(gas))
    print(f"{queries} queries, {active} active, {sum(gas):,} total gas, "
          f"{sum(gas)/active:,.0f} per withdrawal, {max(gas):,} largest call, "
          f"{calldata:,} calldata bytes, {size:,} runtime bytes")
print(f"Gas change {totals[1]/totals[0]-1:+.2%}")
PY
done

# Optional tier and expiry checks with native PostgreSQL on a local Ethereum fork.
if [ -n "${V1_MIXED_BLOCK:-}" ]; then
  cd "$trial"
  cargo +1.94.1 build --release --locked --manifest-path intent-service-rs/Cargo.toml
  python3 - <<'PYTHON'
import hashlib
from pathlib import Path

for path in [
    "crates/target/release/seal-stark",
    "intent-service-rs/target/release/seal-intent-service",
    "releases/prover/seal-wasm/pkg/seal_wasm_bg.wasm",
]:
    print(f"Local SHA-256 {hashlib.sha256(Path(path).read_bytes()).hexdigest()}  {path}")
PYTHON
  ETH_RPC_URL="${ETH_RPC_URL:-$ETHEREUM_MAINNET_RPC}" just test-contracts-release "$V1_MIXED_BLOCK"
  # The previous price measurements cover different Solidity sources.
  just measure-gas
  jq -er --arg block "$V1_MIXED_BLOCK" '
    select(.chain.fork.chainId == 1 and .chain.fork.block == ($block | tonumber))
    | select((.measurements | length) > 0) | .sources.digest' config/measured-gas.json
  just test-intent-service
  check_tier() {
    jq -er --slurpfile prices config/measured-gas.json --argjson tier "$1" '
      select(.fork.blockHash == $prices[0].chain.fork.hash and .sourceDigest == $prices[0].sources.digest)
      | .batches[] | select(.tier == $tier and (.actions | length) == $tier)
      | (.gas + .rootCommit.gas) as $cost
      | select($cost <= .quotedGas and (.transactions | length) == 4)
      | "Tier \($tier) used \($cost) gas including commitRoot, \(.quotedGas - $cost) below quote"
    ' ".local/ethereum-mixed-batches/$2"
  }
  just test-mixed-batches --tier 4 --block "$V1_MIXED_BLOCK" --expiry
  check_tier 4 expiry-receipts.json
  for tier in 8 16; do
    just test-mixed-batches --tier "$tier" --block "$V1_MIXED_BLOCK"
    check_tier "$tier" receipts.json
  done
fi
