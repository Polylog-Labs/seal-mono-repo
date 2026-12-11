#!/usr/bin/env bash
# End-to-end run of the batch route on a local Anvil chain (docs/SPEC.md §B.4):
#   deploy TransactP100TData, TransactVerifierP100T, RootTransact16P100Data0..2,
#   RootVerifierTransact16P100, BatchSettlement, Poseidon1KB16, SealPool (no Aave; EIP-170
#   enforced); N+1 ETH deposits of fresh notes (`seal-stark batch-note`, OS randomness), leaves
#   from Deposit events, commitRoot;
#   N batch client proofs (N = E2E_SLOTS, 1..16, default 8; `seal-stark batch-prove`, bound to the batch tag, masks and salts from
#   OS randomness): every slot a withdrawal to a fresh recipient with its fee to a different
#   fresh relayer (slot 0 spends two notes and keeps its change), each admitted by
#   `seal-stark batch-check`;
#   one 16-slot root proof (`seal-stark aggregate`, N real slots, the rest padding);
#   the four transactions, each under 2^24 gas: authenticateCompact of the FRI paths and of the
#   input paths, certify, settle: every slot paid, 2N nullifiers spent, 3N leaves added;
#   settling the certified batch again settles nothing (every slot skipped as spent);
#   a changed recipient reverts.
# Needs: Rust toolchain, Foundry (forge, cast, anvil), jq, python3.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WORK="${E2E_WORK:-$ROOT/.local/hash-based/e2e-batch-$(date +%Y%m%d-%H%M%S)}"
PORT="${E2E_PORT:-8549}"
RPC="http://127.0.0.1:$PORT"
# Anvil's development account 0 (public test key, not a secret); account 1 submits (its public
# test key too).
DEPLOYER_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
SUBMITTER_KEY=0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d
NOTE=100000000000000000 # 0.1 ether per deposit
FEE=1000000000000000    # 0.001 ether per slot
CAP=16777216
KEY="$ROOT/seal-pool/packages/contracts/test/fixtures/seal/batch/root16.key"
N="${E2E_SLOTS:-8}"
[[ "$N" =~ ^[0-9]+$ ]] && [ "$N" -ge 1 ] && [ "$N" -le 16 ] || { echo "E2E_SLOTS must be 1..16" >&2; exit 1; }
LAST=$((N - 1))

mkdir -p "$WORK"
LOG="$WORK/e2e.log"
log() { echo "[e2e-batch $(date +%H:%M:%S)] $*" | tee -a "$LOG" >&2; }
fail() { log "FAIL: $*"; exit 1; }
eq() { [ "$1" = "$2" ] || fail "$3: expected $2, got $1"; }

log "work dir $WORK"
if [ -n "${SEAL_STARK_BIN:-}" ]; then
  CLI="$SEAL_STARK_BIN"
else
  (cd "$ROOT/crates" && cargo build --release --locked -q -p seal-stark-cli)
  CLI="${CARGO_TARGET_DIR:-$ROOT/crates/target}/release/seal-stark"
fi
[ -x "$CLI" ] || fail "prover is not executable: $CLI"
(cd "$ROOT/seal-pool/packages/contracts" && RUST_LOG=off forge build -q)

anvil --port "$PORT" --silent --code-size-limit 24576 &
ANVIL=$!
trap 'kill $ANVIL 2>/dev/null || true' EXIT
for _ in $(seq 100); do cast chain-id --rpc-url "$RPC" >/dev/null 2>&1 && break; sleep 0.1; done
CHAIN_ID=$(cast chain-id --rpc-url "$RPC")

create() { # contract, constructor args...
  (cd "$ROOT/seal-pool/packages/contracts" && RUST_LOG=off forge create "$1" --rpc-url "$RPC" --private-key "$DEPLOYER_KEY" --broadcast --json \
    ${2:+--constructor-args "${@:2}"}) | jq -r .deployedTo
}
ZERO=0x0000000000000000000000000000000000000000
ZERO_HINT=$(printf '0x%064x' 0)
log "deploy"
TDATA=$(create src/contracts/seal/verifiers/generated/TransactP100TData.sol:TransactP100TData)
VERIFIER=$(create src/contracts/seal/verifiers/TransactVerifierP100T.sol:TransactVerifierP100T "$TDATA")
RD0=$(create src/contracts/seal/verifiers/generated/RootTransact16P100Data.sol:RootTransact16P100Data0)
RD1=$(create src/contracts/seal/verifiers/generated/RootTransact16P100Data.sol:RootTransact16P100Data1)
RD2=$(create src/contracts/seal/verifiers/generated/RootTransact16P100Data.sol:RootTransact16P100Data2)
ROOTV=$(create src/contracts/seal/verifiers/RootVerifierTransact16P100.sol:RootVerifierTransact16P100 "$RD0" "$RD1" "$RD2")
SETTLEMENT=$(create src/contracts/seal/settlement/BatchSettlement.sol:BatchSettlement "$ROOTV")
HASHER=$(create src/contracts/seal/verifiers/Poseidon1KB16.sol:Poseidon1KB16)
# The deployer is the pool manager (seventh argument) and lists ETH idle, the only position used.
DEPLOYER=$(cast wallet address "$DEPLOYER_KEY")
POOL=$(create src/contracts/seal/pool/SealPool.sol:SealPool "$VERIFIER" "$HASHER" "$ZERO" "$ZERO" "$SETTLEMENT" "$ZERO" "$DEPLOYER")
cast send --rpc-url "$RPC" --private-key "$DEPLOYER_KEY" "$POOL" 'registerPosition(address,uint256)' "$ZERO" 0 >/dev/null
log "verifier $VERIFIER root verifier $ROOTV settlement $SETTLEMENT hasher $HASHER pool $POOL"

gas_of() { cast receipt --rpc-url "$RPC" "$1" gasUsed; }
status_of() { cast receipt --rpc-url "$RPC" "$1" status 2>/dev/null; }

log "$((N + 1)) deposits"
for i in $(seq 0 "$N"); do
  pre=$("$CLI" batch-note --shares "$NOTE" --out "$WORK/note$i.json")
  cast send --rpc-url "$RPC" --private-key "$DEPLOYER_KEY" --value "$NOTE" "$POOL" \
    'deposit(address,uint256,bytes32,uint256,bytes32)' "$ZERO" "$NOTE" "$pre" 0 "$ZERO_HINT" >/dev/null
done
cast logs --rpc-url "$RPC" --from-block 0 --address "$POOL" \
  'Deposit(uint256 indexed,bytes32 indexed,uint256,uint256,uint256,bytes32)' --json | jq -r '.[].topics[2]' >"$WORK/leaves.txt"
eq "$(wc -l <"$WORK/leaves.txt" | tr -d ' ')" "$((N + 1))" "leaf count"
cast send --rpc-url "$RPC" --private-key "$DEPLOYER_KEY" "$POOL" 'commitRoot()' >/dev/null

recipient() { printf '0x00000000000000000000000000000000000e4b%02d' "$1"; }
relayer() { printf '0x00000000000000000000000000000000000f4b%02d' "$1"; }
EXPIRY=$(($(cast block --rpc-url "$RPC" latest --field timestamp) + 86400))
log "prove and admit $N batch client proofs"
: >"$WORK/slots.txt"
# slot 0 spends two notes (note0 and noteN) and keeps its change.
out_of() { if [ "$1" = 0 ]; then echo 150000000000000000; else echo "$NOTE"; fi; }
for s in $(seq 0 "$LAST"); do
  if [ "$s" = 0 ]; then notes=(--note "$WORK/note0.json" --note2 "$WORK/note$N.json" --change-out "$WORK/change0.json"); out=150000000000000000
  else notes=(--note "$WORK/note$s.json"); out=$NOTE; fi
  terms=(--chain-id "$CHAIN_ID" --pool "$POOL" --recipient "$(recipient "$s")" --relayer "$(relayer "$s")"
    --fee "$FEE" --public-out "$out" --hint "$(cast keccak "action hint $s")"
    --memo-hash "0x$(printf '%064x' $((s + 1)))" --expiry "$EXPIRY")
  "$CLI" batch-prove "${notes[@]}" --leaves "$WORK/leaves.txt" "${terms[@]}" --out "$WORK/slot$s.proof" >>"$LOG"
  nfs=$("$CLI" batch-check --proof "$WORK/slot$s.proof" "${terms[@]}")
  eq "$nfs" "$(jq -r '.nf | join(" ")' "$WORK/slot$s.proof.json")" "slot $s admitted nullifiers"
  echo "$WORK/slot$s.proof" >>"$WORK/slots.txt"
done
if "$CLI" batch-check --proof "$WORK/slot$LAST.proof" --chain-id "$CHAIN_ID" --pool "$POOL" --recipient "$(recipient "$LAST")" \
  --relayer "$(relayer "$LAST")" --fee "$((FEE + 1))" --public-out "$(out_of "$LAST")" --hint "$(cast keccak "action hint $LAST")" \
  --memo-hash "0x$(printf '%064x' "$N")" --expiry "$EXPIRY" >/dev/null 2>&1; then
  fail "batch-check admitted other terms"
fi

log "aggregate (one 16-slot root proof: $N real, the rest padding)"
case "$(uname -s)" in
  Darwin) timing=(/usr/bin/time -l) ;;
  Linux) timing=(/usr/bin/time -v) ;;
  *) timing=(/usr/bin/time -p) ;;
esac
args=(aggregate --out "$WORK/batch" --slots 16 --key "$KEY" --scratch "${E2E_SCRATCH:-off}" --threads "${E2E_THREADS:-4}")
while IFS= read -r proof; do args+=("$proof"); done <"$WORK/slots.txt"
"${timing[@]}" "$CLI" "${args[@]}" >>"$LOG" 2>"$WORK/aggregate.time"
log "aggregation: $(grep -E ' real |peak memory|resident set size|Elapsed \(wall clock\)|^real' "$WORK/aggregate.time" | tr -s ' ' | tr '\n' ';')"

# The relayer's transport: each path opening as BatchSettlement.authenticateCompact takes it
# (3-byte mask, roots, 3-byte query indices, each column whole or as its one repeated digest,
# the rest unchanged), and the slots' side data.
python3 - "$WORK" "$ROOT/seal-pool/packages/contracts/src/contracts/seal/verifiers/generated/RootTransact16P100Constants.sol" "$N" <<'PY'
import json, re, sys
work, constants = sys.argv[1:3]
queries = int(re.search(r"NUM_QUERIES = (\d+)", open(constants).read()).group(1))
def compact(opening, fri):
    roots, columns, column = (256, 8, 32 * queries) if fri else (96, 24, 32 * queries)
    body = b"".join(opening[roots + 32 * q + 29: roots + 32 * q + 32] for q in range(queries))
    start, mask = roots + column, 0
    for c in range(columns):
        piece = opening[start + c * column: start + (c + 1) * column]
        if piece == piece[:32] * queries:
            mask |= 1 << c
            piece = piece[:32]
        body += piece
    return mask.to_bytes(3, "big") + opening[:roots] + body + opening[start + columns * column:]
for name, fri in (("fri", True), ("inputs", False)):
    open(f"{work}/batch/{name}.packet", "w").write("0x" + compact(open(f"{work}/batch/root.{name}", "rb").read(), fri).hex())
slots = []
for s in range(int(sys.argv[3])):
    m = json.load(open(f"{work}/slot{s}.proof.json"))["meta"]
    slots.append(f"({m['recipient']},{m['relayer']},{m['fee']},{m['memoHash']},{m['hint']},{m['expiry']})")
open(f"{work}/batch/slots.arg", "w").write("[" + ",".join(slots) + "]")
PY
DIGEST=$(jq -r .digest "$WORK/batch/batch.json")
PACKED="0x$(xxd -p "$WORK/batch/slots.packed" | tr -d '\n')"
SLOTS=$(cat "$WORK/batch/slots.arg")
SETTLE='settle(address,bytes,bytes,(address,address,uint256,bytes32,bytes32,uint256)[])'
# send SIG ARGS...: one transaction from the submitter with a 2^24 gas limit; prints its hash.
send() {
  cast send --rpc-url "$RPC" --private-key "$SUBMITTER_KEY" --gas-limit "$CAP" --json "$SETTLEMENT" "$@" | jq -r .transactionHash
}

log "four transactions"
before=$(cast balance --rpc-url "$RPC" "$POOL")
leaves=$(cast call --rpc-url "$RPC" "$POOL" 'nextIndex()(uint256)')
total=0
for step in fri inputs certify settle; do
  case $step in
    fri) tx=$(send 'authenticateCompact(bool,bytes)' true "$(cat "$WORK/batch/fri.packet")") ;;
    inputs) tx=$(send 'authenticateCompact(bool,bytes)' false "$(cat "$WORK/batch/inputs.packet")") ;;
    certify) tx=$(send 'certify(bytes,bytes32)' "0x$(xxd -p "$WORK/batch/root.prefix" | tr -d '\n')" "$DIGEST") ;;
    settle) tx=$(send "$SETTLE" "$POOL" 0x "$PACKED" "$SLOTS") ;;
  esac
  eq "$(status_of "$tx")" "1 (success)" "$step status"
  g=$(gas_of "$tx")
  [ "$g" -lt "$CAP" ] || fail "$step gas $g >= $CAP"
  total=$((total + g))
  log "$step gas $g"
done
log "four transactions: $total gas, $((total / N)) per action"
topic=$(cast keccak 'Transact(bytes32,bytes32,bytes32,bytes32,bytes32,uint256,bytes32,bytes32)')
published=$(cast receipt --rpc-url "$RPC" --json "$tx" | jq -c --arg t "$topic" '[.logs[] | select(.topics[0] == $t) | "0x" + .data[-64:]]')
expected=$(for s in $(seq 0 "$LAST"); do jq -c .meta.hint "$WORK/slot$s.proof.json"; done | jq -sc .)
eq "$published" "$expected" "$N published slot hints"
for s in $(seq 0 "$LAST"); do
  want=$((NOTE - FEE)); [ "$s" = 0 ] && want=$((150000000000000000 - FEE))
  eq "$(cast balance --rpc-url "$RPC" "$(recipient "$s")")" "$want" "recipient $s"
  eq "$(cast balance --rpc-url "$RPC" "$(relayer "$s")")" "$FEE" "relayer $s fee"
  for k in 0 1; do
    eq "$(cast call --rpc-url "$RPC" "$POOL" 'nullifierSpent(bytes32)(bool)' "$(jq -r ".nf[$k]" "$WORK/slot$s.proof.json")")" "true" "slot $s nullifier $k"
  done
done
eq "$(cast balance --rpc-url "$RPC" "$POOL")" "$((before - 150000000000000000 - LAST * NOTE))" "pool payout (0.15 + $LAST x 0.1)"
eq "$(cast call --rpc-url "$RPC" "$POOL" 'nextIndex()(uint256)')" "$((leaves + 3 * N))" "$((3 * N)) output leaves"

log "settling the certified batch again settles nothing"
before=$(cast balance --rpc-url "$RPC" "$POOL")
tx=$(send "$SETTLE" "$POOL" 0x "$PACKED" "$SLOTS")
eq "$(status_of "$tx")" "1 (success)" "replay status"
eq "$(cast receipt --rpc-url "$RPC" --json "$tx" | jq --arg t "$(cast keccak 'BatchSlotSkipped(uint256,uint256)')" '[.logs[] | select(.topics[0] == $t)] | length')" "$N" "$N slots skipped"
eq "$(cast balance --rpc-url "$RPC" "$POOL")" "$before" "replay moved no funds"
log "replay gas $(gas_of "$tx")"

log "a changed recipient must revert"
if cast call --rpc-url "$RPC" "$SETTLEMENT" "$SETTLE" "$POOL" 0x "$PACKED" "${SLOTS/$(recipient "$LAST")/0x000000000000000000000000000000000000dEaD}" >/dev/null 2>&1; then
  fail "redirected slot accepted"
fi
echo "$total" >"$WORK/batch-gas.txt"
log "PASS"
