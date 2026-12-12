#!/usr/bin/env bash
# Browser proving end to end (docs/SPEC.md §7): Chrome (Chromium), Firefox and WebKit, headless
# through Playwright, each prove a private transfer and a consolidation in the page's Web Worker
# (seal/crates/wasm/js; cross-origin isolated, so with WASM threads), and the proofs are submitted to SealPool with the real
# TransactVerifierP100T and ConsolidateVerifierP100T on a local Anvil chain.
#   deploy as scripts/e2e.sh (TransactP100TData, TransactVerifierP100T, ConsolidateP100TData,
#     ConsolidateVerifierP100T, Poseidon1KB16, a mock Aave pool, WETH, a mock ERC-20, SealPool with
#     the pool manager), and the manager lists the ERC-20's idle position;
#   per browser: Alice deposits a tokenA note to pay Bob and two to merge (one key); the
#     browser proves the transfer (300 to Bob, a private fee note of 1 to the relayer, 699
#     change) and the consolidation (2 notes + 6 dummies), each with a fresh 1,502-byte memo
#     (docs/SPEC.md §4.13): the result binds memoHash = keccak256(memo) and carries the memo
#     beside the proof, and the calldata carries only the hash;
#     both are submitted, their nullifiers must be spent and their output commitments must be
#     leaves of the pool; the transfer is also proved single-threaded (a page that is not
#     isolated) for the measurements, and not submitted.
# Every key, blinding, mask and salt comes from OS randomness (crypto.getRandomValues in WASM).
# Options: BROWSERS="chromium firefox" (default: chromium firefox webkit).
# Needs: Rust toolchain with wasm32-unknown-unknown, wasm-pack, Node 22 and the workspace install
# (`just install`: Playwright in crates/seal-wasm/js; its browsers are installed on first use),
# Foundry, jq.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WORK="${E2E_WORK:-$ROOT/.local/hash-based/e2e-browser-$(date +%Y%m%d-%H%M%S)}"
JS="$ROOT/crates/seal-wasm/js"
BROWSERS="${BROWSERS:-chromium firefox webkit}"
PORT="${E2E_PORT:-$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')}"
RPC="http://127.0.0.1:$PORT"
# Anvil's development accounts (public test keys, not secrets; all unlocked).
DEPLOYER_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
ALICE=0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
MANAGER=0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc # account 5: the pool manager (lists positions)
ZERO=0x0000000000000000000000000000000000000000
ZERO_HINT=$(printf '0x%064x' 0)
E18=000000000000000000

mkdir -p "$WORK"
LOG="$WORK/e2e.log"
log() { echo "[e2e-browser $(date +%H:%M:%S)] $*" | tee -a "$LOG" >&2; }
fail() { log "FAIL: $*"; exit 1; }
eq() { [ "$1" = "$2" ] || fail "$3: expected $2, got $1"; }

log "work dir $WORK"
"$ROOT/scripts/hash-based/wasm.sh" >>"$LOG" 2>&1
(cd "$JS" && npx --no-install playwright install $BROWSERS >>"$LOG" 2>&1) \
  || fail "Playwright is missing for $JS: run just install"
(cd "$ROOT/crates" && cargo build --release --locked -q -p seal-stark-cli)
CLI="${CARGO_TARGET_DIR:-$ROOT/crates/target}/release/seal-stark"
(cd "$ROOT/seal-pool/packages/contracts" && RUST_LOG=off forge build -q)

anvil --port "$PORT" --silent --code-size-limit 24576 --gas-limit 30000000 &
ANVIL=$!
trap 'kill $ANVIL 2>/dev/null || true' EXIT
for _ in $(seq 100); do cast chain-id --rpc-url "$RPC" >/dev/null 2>&1 && break; sleep 0.1; done
kill -0 "$ANVIL" 2>/dev/null || fail "anvil did not start on port $PORT"
CHAIN_ID=$(cast chain-id --rpc-url "$RPC")

create() { # contract, constructor args...
  (cd "$ROOT/seal-pool/packages/contracts" && RUST_LOG=off forge create "$1" --rpc-url "$RPC" --private-key "$DEPLOYER_KEY" --broadcast --json \
    ${2:+--constructor-args "${@:2}"}) | jq -r .deployedTo
}
send() { # from, to, signature, args...; prints the transaction hash
  cast send --rpc-url "$RPC" --unlocked --from "$1" --json "$2" "${@:3}" | jq -r .transactionHash
}
# send_hex FROM TO HEX: a large-calldata transaction over JSON-RPC; prints the hash.
send_hex() {
  jq -n --arg f "$1" --arg t "$2" --arg d "$3" \
    '{jsonrpc: "2.0", id: 1, method: "eth_sendTransaction", params: [{from: $f, to: $t, data: $d, gas: "0xe4e1c0"}]}' >"$WORK/rpc.json"
  curl -s -H 'content-type: application/json' --data @"$WORK/rpc.json" "$RPC" | jq -r '.result // empty'
}
must_succeed() { # label, tx
  eq "$(cast receipt --rpc-url "$RPC" "$2" status)" "1 (success)" "$1 status"
  local g; g=$(cast receipt --rpc-url "$RPC" "$2" gasUsed); log "  gas $1: $g"
}
spent() { cast call --rpc-url "$RPC" "$POOL" 'nullifierSpent(bytes32)(bool)' "$1"; }

log "deploy"
DATA=$(create src/contracts/seal/verifiers/generated/TransactP100TData.sol:TransactP100TData)
VERIFIER=$(create src/contracts/seal/verifiers/TransactVerifierP100T.sol:TransactVerifierP100T "$DATA")
CDATA=$(create src/contracts/seal/verifiers/generated/ConsolidateP100TData.sol:ConsolidateP100TData)
CVERIFIER=$(create src/contracts/seal/verifiers/ConsolidateVerifierP100T.sol:ConsolidateVerifierP100T "$CDATA")
HASHER=$(create src/contracts/seal/verifiers/Poseidon1KB16.sol:Poseidon1KB16)
AAVE=$(create test/seal/mocks/MockAave.sol:MockAavePool)
WETH=$(create test/seal/mocks/MockERC20.sol:MockWETH)
TOKA=$(create test/seal/mocks/MockERC20.sol:MockERC20)
POOL=$(create src/contracts/seal/pool/SealPool.sol:SealPool "$VERIFIER" "$HASHER" "$AAVE" "$WETH" "$ZERO" "$CVERIFIER" "$MANAGER")
log "pool $POOL verifier $VERIFIER consolidate verifier $CVERIFIER"
must_succeed "registerPosition (ERC-20 idle)" "$(send "$MANAGER" "$POOL" 'registerPosition(address,uint256)' "$TOKA" 0)"

DEP_TOPIC=$(cast keccak 'Deposit(uint256,bytes32,uint256,uint256,uint256,bytes32)')
TX_TOPIC=$(cast keccak 'Transact(bytes32,bytes32,bytes32,bytes32,bytes32,uint256,bytes32,bytes32)')
CONS_TOPIC=$(cast keccak 'Consolidate(bytes32[8],bytes32,uint256,bytes32,bytes32)')
EXPIRY=$(( $(cast block --rpc-url "$RPC" latest -f timestamp) + 86400 ))

# deposit KEY_FILE AMOUNT [SAME_KEY_AS]: a tokenA note of a fresh key (or of SAME_KEY_AS's key).
deposit() {
  local pre tx shares
  pre=$("$CLI" note ${3:+--key "$3"} --out "$1")
  send "$ALICE" "$TOKA" 'mint(address,uint256)' "$ALICE" "$2" >/dev/null
  send "$ALICE" "$TOKA" 'approve(address,uint256)' "$POOL" "$2" >/dev/null
  tx=$(send "$ALICE" "$POOL" 'deposit(address,uint256,bytes32,uint256,bytes32)' "$TOKA" "$2" "$pre" 0 "$ZERO_HINT")
  eq "$(cast receipt --rpc-url "$RPC" "$tx" status)" "1 (success)" "deposit"
  shares=$(cast receipt --rpc-url "$RPC" --json "$tx" | jq -r --arg t "$DEP_TOPIC" '.logs[] | select(.topics[0] == $t) | .data[130:194]')
  "$CLI" deposit --note "$1" --token "$TOKA" --shares "$(cast to-dec "0x$shares")" --out "$1" >/dev/null
}
# The pool's leaves (`INDEX CM...` lines, as scripts/e2e.sh; a Transact event appends three),
# then commit the root.
sync() {
  cast logs --rpc-url "$RPC" --from-block 0 --address "$POOL" --json >"$WORK/logs.json"
  jq -r --arg d "$DEP_TOPIC" --arg t "$TX_TOPIC" --arg c "$CONS_TOPIC" '.[]
    | if .topics[0] == $d then "0x" + .data[2:66] + " " + .topics[2]
      elif .topics[0] == $t then "0x" + .data[194:258] + " 0x" + .data[2:66] + " 0x" + .data[66:130] + " 0x" + .data[130:194]
      elif .topics[0] == $c then "0x" + .data[578:642] + " 0x" + .data[514:578]
      else empty end' "$WORK/logs.json" >"$WORK/leaves.txt"
  must_succeed "commitRoot" "$(send "$ALICE" "$POOL" 'commitRoot()')"
}
is_leaf() { grep -qiw -- "$1" "$WORK/leaves.txt"; } # CM: is it one of the pool's leaves?
# leaf_index NOTE: the leaf index of the note's commitment (a witness's `inIndex`).
leaf_index() {
  python3 -I - "$WORK/leaves.txt" "$(jq -r .cm "$1")" <<'PY'
import sys
cm = sys.argv[2].lower()
for line in open(sys.argv[1]):
    first, *cms = line.split()
    for k, c in enumerate(cms):
        if c.lower() == cm:
            print(int(first, 16) + k)
            raise SystemExit
raise SystemExit("note is not a leaf")
PY
}

log "deposits (three tokenA notes per browser)"
for b in $BROWSERS; do
  deposit "$WORK/$b-pay.json" "1000$E18"
  deposit "$WORK/$b-m0.json" "100$E18"
  deposit "$WORK/$b-m1.json" "200$E18" "$WORK/$b-m0.json"
done
BOB_PRE=$("$CLI" note --out "$WORK/bob.json")
FEE_PRE=$("$CLI" note --out "$WORK/relayer-fee.json") # the relayer's private fee note (SPEC §2.1)
sync
LEAVES=$(jq -R . "$WORK/leaves.txt" | jq -s .)
CTX=$(jq -n --argjson c "$CHAIN_ID" --arg p "$POOL" --argjson e "$EXPIRY" \
  '{chainId: $c, pool: $p, expiry: $e}')
# A fresh memo (random bytes stand in for the sealed envelope and the hint; clients/memo).
new_memo() { echo "0x$(head -c 1502 /dev/urandom | xxd -p | tr -d '\n')"; }
for b in $BROWSERS; do
  for kind in transact consolidate; do new_memo >"$WORK/$b-$kind.memo"; done
  jq -n --arg m "$(cat "$WORK/$b-transact.memo")" --slurpfile n "$WORK/$b-pay.json" --argjson l "$LEAVES" --arg to "$BOB_PRE" --arg s "300$E18" \
    --arg fp "$FEE_PRE" --arg fs "1$E18" --argjson ctx "$CTX" --argjson i "$(leaf_index "$WORK/$b-pay.json")" \
    '$ctx + {in: [$n[0]], inIndex: [$i], leaves: $l, toPre: $to, toShares: $s, feePre: $fp, feeShares: $fs, memo: $m}' >"$WORK/$b-transact-witness.json"
  jq -n --arg m "$(cat "$WORK/$b-consolidate.memo")" --slurpfile a "$WORK/$b-m0.json" --slurpfile c "$WORK/$b-m1.json" --argjson l "$LEAVES" \
    --argjson ctx "$CTX" --argjson i0 "$(leaf_index "$WORK/$b-m0.json")" --argjson i1 "$(leaf_index "$WORK/$b-m1.json")" \
    '$ctx + {in: [$a[0], $c[0]], inIndex: [$i0, $i1], leaves: $l, memo: $m}' >"$WORK/$b-consolidate-witness.json"
done

log "prove in the browsers ($BROWSERS)"
: >"$WORK/browsers.txt"
# shellcheck disable=SC2086
node --experimental-strip-types "$JS/browser-test.ts" "$ROOT/.local/hash-based/wasm" "$WORK" $BROWSERS 2>&1 | tee -a "$LOG" >&2

log "submit the browser proofs to SealPool"
for b in $BROWSERS; do
  for kind in transact consolidate; do
    r="$WORK/$b-$kind.json"
    eq "$(jq -r .pool "$r")" "$(echo "$POOL" | tr 'A-F' 'a-f')" "$b $kind: pool"
    memo=$(cat "$WORK/$b-$kind.memo")
    eq "$(jq -r .memo "$r")" "$memo" "$b $kind: memo beside the proof"
    eq "$(jq -r .memoHash "$r")" "$(cast keccak "$memo")" "$b $kind: memoHash = keccak256(memo)"
    if jq -r .calldata "$r" | grep -q "${memo:2:64}"; then fail "$b $kind: memo bytes in the calldata"; fi
    must_succeed "$b $kind ($(jq -r .method "$r"))" "$(send_hex "$ALICE" "$POOL" "$(jq -r .calldata "$r")")"
    for nf in $(jq -r '.nf | if type == "array" then .[] else . end' "$r"); do
      eq "$(spent "$nf")" "true" "$b $kind: nullifier spent"
    done
  done
done
sync
for b in $BROWSERS; do
  is_leaf "$(jq -r '.cm[0]' "$WORK/$b-transact.json")" || fail "$b: Bob's note is not a leaf"
  is_leaf "$(jq -r '.changeNote.cm' "$WORK/$b-transact.json")" || fail "$b: change note is not a leaf"
  eq "$(jq -r '.changeNote.cm' "$WORK/$b-transact.json")" "$(jq -r '.cm[1]' "$WORK/$b-transact.json")" "$b: change is output 1"
  eq "$(jq -r .changeNote.shares "$WORK/$b-transact.json")" "699$E18" "$b: change shares"
  is_leaf "$(jq -r '.cm[2]' "$WORK/$b-transact.json")" || fail "$b: the relayer's fee note is not a leaf"
  is_leaf "$(jq -r '.mergedNote.cm' "$WORK/$b-consolidate.json")" || fail "$b: merged note is not a leaf"
  eq "$(jq -r .mergedNote.shares "$WORK/$b-consolidate.json")" "300$E18" "$b: merged shares"
done
log "prove time and peak WASM memory per browser:"
tee -a "$LOG" <"$WORK/browsers.txt" >&2
log "PASS"
