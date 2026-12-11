#!/usr/bin/env bash
# End-to-end run of SealPool with the real TransactVerifierP100T and ConsolidateVerifierP100T on a local Anvil chain
# (docs/SPEC.md). Every key, blinding, mask and salt comes from OS randomness.
#   deploy TransactP100TData, TransactVerifierP100T, ConsolidateP100TData, ConsolidateVerifierP100T, Poseidon1KB16, a mock Aave pool, WETH,
#     two mock ERC-20s, SealPool, IntentAdapter, RfqAdapter (EIP-170 enforced)
#   pool manager: lists the positions used (add-only); a deposit into an unlisted one reverts
#   deposits: Alice ETH idle, ERC-20 idle, ERC-20 Aave; Carol ERC-20 (tokenB) idle
#   sponsored deposit: Dave signs a DepositAdapter deposit and a permit, the relayer submits it
#   transfer: Alice sends 300 tokenA privately to Bob's key (self-submitted, nothing public)
#   withdraw: Bob withdraws 200 through a relayer (5 to the relayer as its fee)
#   yield:    the mock Aave index rises 10%; Alice withdraws her Aave note with the yield
#   intent:   the manager schedules a 10 bps fill fee, 14 days pass, anyone activates it;
#             Alice sells 400 tokenA for ETH (Dutch auction); a solver fills it paying credit +
#             fee; anyone claims the fee to the manager; the manager lowers the fee to 0 (at once)
#   RFQ:      Alice pays 0.5 ETH to Carol, Carol pays 800 tokenB to Alice, settled atomically
#   Carol withdraws the 0.5 ETH note she received, relayed; a redirected copy, a replay of
#   every flow and a tampered intent must revert.
#   consolidation: Alice deposits 3 tokenA notes under one key, a third party submits the proof
#     (3 notes + 5 dummies -> 1), Alice withdraws the merged note.
#   two open orders: Alice splits a tokenA note in two (self-transfer) and places a limit order
#     on each; one solver call fills both (SPEC §4.3, "Several open orders").
# Gas is logged per transaction (receipts: intrinsic + calldata + execution).
# Needs: Rust toolchain, Foundry (forge, cast, anvil), jq, python3.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WORK="${E2E_WORK:-$ROOT/.local/hash-based/e2e-$(date +%Y%m%d-%H%M%S)}"
# A free port by default: never attach to someone else's Anvil.
PORT="${E2E_PORT:-$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')}"
RPC="http://127.0.0.1:$PORT"
# Anvil's development accounts (public test keys, not secrets; all unlocked).
DEPLOYER_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
ALICE=0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266   # account 0: Alice's wallet, deployer
RELAYER=0x70997970C51812dc3A010C7d01b50e0d17dc79C8 # account 1
SOLVER=0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC  # account 2
CAROL=0x90F79bf6EB2c4f870365E785982E1f101E93b906   # account 3: Carol's wallet, RFQ settler
MANAGER=0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc # account 5: the pool manager
# Fresh payees (no history, so their balances are exactly what the pool paid).
BOB_OUT=0x00000000000000000000000000000000000B0b01
ALICE_OUT=0x00000000000000000000000000000000000a11CE
CAROL_OUT=0x00000000000000000000000000000000000CA201
MERGED_OUT=0x00000000000000000000000000000000000C0501
ZERO=0x0000000000000000000000000000000000000000
ZERO_HINT=$(printf '0x%064x' 0)
E18=000000000000000000
HALF=500000000000000000 # 0.5 ETH

mkdir -p "$WORK"
LOG="$WORK/e2e.log"
GAS="$WORK/gas.txt"
: >"$GAS"
log() { echo "[e2e $(date +%H:%M:%S)] $*" | tee -a "$LOG" >&2; }
fail() { log "FAIL: $*"; exit 1; }
eq() { [ "$1" = "$2" ] || fail "$3: expected $2, got $1"; }

log "work dir $WORK"
(cd "$ROOT/crates" && cargo build --release --locked -q -p seal-stark-cli) # crates/rust-toolchain.toml applies from crates/
CLI="${CARGO_TARGET_DIR:-$ROOT/crates/target}/release/seal-stark"
(cd "$ROOT/seal-pool/packages/contracts" && RUST_LOG=off forge build -q)
CD="python3 $ROOT/scripts/hash-based/calldata.py"

anvil --port "$PORT" --silent --code-size-limit 24576 --gas-limit 30000000 &
ANVIL=$!
trap 'kill $ANVIL 2>/dev/null || true' EXIT
for _ in $(seq 100); do cast chain-id --rpc-url "$RPC" >/dev/null 2>&1 && break; sleep 0.1; done
kill -0 "$ANVIL" 2>/dev/null || fail "anvil did not start on port $PORT"
eq "$(cast block-number --rpc-url "$RPC")" "0" "a fresh chain on port $PORT"
CHAIN_ID=$(cast chain-id --rpc-url "$RPC")

create() { # contract, constructor args...
  (cd "$ROOT/seal-pool/packages/contracts" && RUST_LOG=off forge create "$1" --rpc-url "$RPC" --private-key "$DEPLOYER_KEY" --broadcast --json \
    ${2:+--constructor-args "${@:2}"}) | jq -r .deployedTo
}
send() { # from, to, signature, args... (value via VALUE=); prints the transaction hash
  cast send --rpc-url "$RPC" --unlocked --from "$1" --value "${VALUE:-0}" --json "$2" "${@:3}" | jq -r .transactionHash
}
call() { cast call --rpc-url "$RPC" "$@" | awk '{print $1}'; }
gas_of() { cast receipt --rpc-url "$RPC" "$1" gasUsed; }
status_of() { cast receipt --rpc-url "$RPC" "$1" status 2>/dev/null; }
record() { # label, tx: log and keep the gas
  local g; g=$(gas_of "$2"); log "  gas $1: $g"; printf '%-44s %10s\n' "$1" "$g" >>"$GAS"
}
# send_data FROM TO VALUE DATA_FILE: a large-calldata transaction over JSON-RPC (gas limit 15M,
# so a reverting call is mined with status 0 instead of failing estimation); prints the hash.
send_data() {
  $CD rpc "$1" "$2" "$3" 15000000 "$4" >"$WORK/rpc.json"
  curl -s -H 'content-type: application/json' --data @"$WORK/rpc.json" "$RPC" | jq -r '.result // empty'
}
must_succeed() { # label, tx
  eq "$(status_of "$2")" "1 (success)" "$1 status"
  record "$1" "$2"
}
# must_revert LABEL ERROR FROM TO VALUE DATA_FILE: the call reverts with ERROR (a signature),
# and the transaction, sent anyway, is mined with status 0.
must_revert() {
  local want got tx
  want=$(cast sig "$2")
  $CD rpc "$3" "$4" "$5" 15000000 "$6" call >"$WORK/rpc.json"
  got=$(curl -s -H 'content-type: application/json' --data @"$WORK/rpc.json" "$RPC" | jq -r '.error.data // "none"')
  eq "${got:0:10}" "$want" "$1: revert reason"
  tx=$(send_data "$3" "$4" "$5" "$6")
  [ -n "$tx" ] || fail "$1: not mined"
  eq "$(status_of "$tx")" "0 (failed)" "$1: status"
  log "  reverted as expected: $1 ($2)"
}
bal() { call "$1" 'balanceOf(address)(uint256)' "$2"; }
ge() { python3 -c "import sys; sys.exit(0 if int('$1') >= int('$2') else 1)" || fail "$3: $1 < $2"; }

log "deploy"
DATA=$(create src/contracts/seal/verifiers/generated/TransactP100TData.sol:TransactP100TData)
VERIFIER=$(create src/contracts/seal/verifiers/TransactVerifierP100T.sol:TransactVerifierP100T "$DATA")
HASHER=$(create src/contracts/seal/verifiers/Poseidon1KB16.sol:Poseidon1KB16)
AAVE=$(create test/seal/mocks/MockAave.sol:MockAavePool)
WETH=$(create test/seal/mocks/MockERC20.sol:MockWETH)
TOKA=$(create test/seal/mocks/MockERC20.sol:MockERC20)
TOKB=$(create test/seal/mocks/MockERC20.sol:MockERC20)
send "$ALICE" "$AAVE" 'listReserve(address)' "$TOKA" >/dev/null
send "$ALICE" "$AAVE" 'listReserve(address)' "$WETH" >/dev/null
# The fifth argument (batch settlement) is zero: batches run in scripts/hash-based/e2e-batch.sh.
# The sixth is the consolidation verifier.
CDATA=$(create src/contracts/seal/verifiers/generated/ConsolidateP100TData.sol:ConsolidateP100TData)
CVERIFIER=$(create src/contracts/seal/verifiers/ConsolidateVerifierP100T.sol:ConsolidateVerifierP100T "$CDATA")
# The seventh is the pool manager.
POOL=$(create src/contracts/seal/pool/SealPool.sol:SealPool "$VERIFIER" "$HASHER" "$AAVE" "$WETH" "$ZERO" "$CVERIFIER" "$MANAGER")
INTENTS=$(create src/contracts/seal/adapters/IntentAdapter.sol:IntentAdapter "$POOL")
RFQ=$(create src/contracts/seal/adapters/RfqAdapter.sol:RfqAdapter "$POOL")
log "verifier $VERIFIER hasher $HASHER aave $AAVE weth $WETH tokenA $TOKA tokenB $TOKB"
log "pool $POOL intents $INTENTS rfq $RFQ"

DEP_TOPIC=$(cast keccak 'Deposit(uint256,bytes32,uint256,uint256,uint256,bytes32)')
TX_TOPIC=$(cast keccak 'Transact(bytes32,bytes32,bytes32,bytes32,bytes32,uint256,bytes32,bytes32)')
CONS_TOPIC=$(cast keccak 'Consolidate(bytes32[8],bytes32,uint256,bytes32,bytes32)')
MEMO=$(cast keccak "seal e2e memo") # the sponsored deposit's signed memoHash
MEMO_N=0
memo() { # a fresh random memo of MEMO_BYTES (1,502) bytes, delivered off chain; prints its path
  MEMO_N=$((MEMO_N + 1))
  local f="$WORK/memo-$MEMO_N.bin"
  head -c 1502 /dev/urandom >"$f"
  echo "$f"
}
memo_check() { # PROOF_JSON MEMO_FILE: the payload matches the bound hash and stays beside the proof
  local data want; data="0x$(od -An -v -tx1 "$2" | tr -d ' \n')"
  want=$(cast keccak "$data")
  [ "$(jq -r .memo "$1")" = "$data" ] || { echo "memo payload of $1 differs from $2" >&2; exit 1; }
  [ "$(jq -r .memoHash "$1")" = "$want" ] || { echo "memoHash of $1 is not keccak256 of $2" >&2; exit 1; }
  if jq -r '.proof, (.calldata // "")' "$1" | grep -qi "$(od -An -v -tx1 -N 32 "$2" | tr -d ' \n')"; then
    echo "$1 carries memo bytes in its proof or calldata" >&2; exit 1
  fi
}
pos() { python3 -c "print(hex(int('$1', 16) | ($2 << 160)))"; } # token | mode << 160
now() { cast block --rpc-url "$RPC" latest -f timestamp; }
# 30 days: the proofs outlive the 14-day fee increase delay the intent section waits out.
EXPIRY=$(( $(now) + 30 * 86400 ))

log "pool manager: list the positions (add-only)"
must_succeed "registerPosition (ETH idle)" "$(send "$MANAGER" "$POOL" 'registerPosition(address,uint256)' "$ZERO" 0)"
must_succeed "registerPosition (ERC-20 idle)" "$(send "$MANAGER" "$POOL" 'registerPosition(address,uint256)' "$TOKA" 0)"
must_succeed "registerPosition (ERC-20 Aave)" "$(send "$MANAGER" "$POOL" 'registerPosition(address,uint256)' "$TOKA" 1)"
send "$MANAGER" "$POOL" 'registerPosition(address,uint256)' "$TOKB" 0 >/dev/null
eq "$(call "$POOL" 'registered(uint256)(bool)' "$(pos "$TOKA" 1)")" "true" "tokenA Aave listed"
# WETH idle is a valid position but was never listed.
cast calldata 'deposit(address,uint256,bytes32,uint256,bytes32)' "$WETH" 1 "$(printf '0x%064x' 1)" 0 "$ZERO_HINT" >"$WORK/unlisted.hex"
must_revert "deposit into an unlisted position" 'PositionNotRegistered()' "$ALICE" "$POOL" 0 "$WORK/unlisted.hex"
cast calldata 'registerPosition(address,uint256)' "$WETH" 0 >"$WORK/list-weth.hex"
must_revert "registerPosition by a non-manager" 'NotPoolManager(address)' "$ALICE" "$POOL" 0 "$WORK/list-weth.hex"

# deposit KEY_FILE TOKEN MODE AMOUNT FROM LABEL [SAME_KEY_AS]: a note of a fresh key (or of the
# key in SAME_KEY_AS); checks the event's cm.
deposit() {
  local key=$1 token=$2 mode=$3 amount=$4 from=$5 pre tx rc shares cm hint
  if [ -n "${8:-}" ]; then
    pre=$("$CLI" note --words "$8" --pool "$POOL" --chain-id "$CHAIN_ID" --out "$key")
  else
    pre=$("$CLI" note ${7:+--key "$7"} --out "$key")
  fi
  hint=$(jq -r --arg zero "$ZERO_HINT" '.depositHint // $zero' "$key")
  if [ "$token" = "$ZERO" ]; then
    tx=$(VALUE=$amount send "$from" "$POOL" 'deposit(address,uint256,bytes32,uint256,bytes32)' "$token" "$amount" "$pre" "$mode" "$hint")
  else
    send "$from" "$token" 'mint(address,uint256)' "$from" "$amount" >/dev/null
    send "$from" "$token" 'approve(address,uint256)' "$POOL" "$amount" >/dev/null
    tx=$(send "$from" "$POOL" 'deposit(address,uint256,bytes32,uint256,bytes32)' "$token" "$amount" "$pre" "$mode" "$hint")
  fi
  must_succeed "$6" "$tx"
  rc=$(cast receipt --rpc-url "$RPC" --json "$tx" | jq -c --arg t "$DEP_TOPIC" '.logs[] | select(.topics[0] == $t)')
  shares=$(cast to-dec "0x$(jq -r '.data[130:194]' <<<"$rc")")
  cm=$("$CLI" deposit --note "$key" --token "$token" --mode "$mode" --shares "$shares" --out "$key" | jq -r .cm)
  eq "$cm" "$(jq -r '.topics[2]' <<<"$rc")" "$6: commitment"
}
# The pool's leaves from its Deposit, Transact (data: cm0, cm1, cm2, firstIndex, memoHash) and
# Consolidate events (data: nf[8], cm, index, memoHash), then commit the current root.
sync() {
  cast logs --rpc-url "$RPC" --from-block 0 --address "$POOL" --json >"$WORK/logs.json"
  jq -r --arg d "$DEP_TOPIC" --arg t "$TX_TOPIC" --arg c "$CONS_TOPIC" '.[]
    | if .topics[0] == $d then "0x" + .data[2:66] + " " + .topics[2]
      elif .topics[0] == $t then "0x" + .data[194:258] + " 0x" + .data[2:66] + " 0x" + .data[66:130] + " 0x" + .data[130:194]
      elif .topics[0] == $c then "0x" + .data[578:642] + " 0x" + .data[514:578]
      else empty end' "$WORK/logs.json" >"$WORK/leaves.txt"
  local tx; tx=$(send "$RELAYER" "$POOL" 'commitRoot()')
  must_succeed "commitRoot ($(wc -l <"$WORK/leaves.txt" | tr -d ' ') events)" "$tx"
}
prove() { # OUT, transact args...: prove (OS randomness) against the synced leaves
  local out=$1 m; shift
  m=$(memo)
  "$CLI" transact --leaves "$WORK/leaves.txt" --chain-id "$CHAIN_ID" --pool "$POOL" --memo "$m" --out "$out" "$@" >>"$LOG"
  memo_check "$out" "$m"
}
submit() { # FROM PROOF_JSON [RECIPIENT]: SealPool.transact; prints the hash
  $CD transact "$2" ${3:+"$3"} >"$WORK/data.hex"
  send_data "$1" "$POOL" 0 "$WORK/data.hex"
}
transact_data() { # PROOF_JSON [RECIPIENT]: SealPool.transact calldata into a file; prints its path
  local f="$WORK/$(basename "$1" .json)${2:+-to-$2}.hex"
  $CD transact "$1" ${2:+"$2"} >"$f"
  echo "$f"
}
spent() { call "$POOL" 'nullifierSpent(bytes32)(bool)' "$(jq -r ".nf[$2]" "$1")"; }

log "deposits"
deposit "$WORK/alice-eth.json" "$ZERO" 0 "1$E18" "$ALICE" "deposit ETH idle (1 ETH)"
deposit "$WORK/alice-a.json" "$TOKA" 0 "1000$E18" "$ALICE" "deposit ERC-20 idle (1000 tokenA)"
deposit "$WORK/alice-aave.json" "$TOKA" 1 "500$E18" "$ALICE" "deposit ERC-20 Aave (500 tokenA, first)"
deposit "$WORK/carol-b.json" "$TOKB" 0 "1000$E18" "$CAROL" "deposit ERC-20 idle (1000 tokenB, first)"
deposit "$WORK/alice-a2.json" "$TOKA" 0 "10$E18" "$ALICE" "deposit ERC-20 idle (warm)"
deposit "$WORK/alice-aave2.json" "$TOKA" 1 "10$E18" "$ALICE" "deposit ERC-20 Aave (warm)"
deposit "$WORK/alice-eth2.json" "$ZERO" 0 "1$E18" "$ALICE" "deposit ETH idle (warm)"
eq "$(cast balance --rpc-url "$RPC" "$POOL")" "2$E18" "pool ETH"

log "sponsored deposit: Dave signs (EIP-712, no ETH spent), the relayer submits (fee <= cap)"
# Self-contained (docs/SPEC.md §4.8): its own adapter and an ERC-2612 test token.
DAVE_KEY=0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a # Anvil account 4
DAVE=0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65
DEPOSITS=$(create src/contracts/seal/adapters/DepositAdapter.sol:DepositAdapter "$POOL")
TOKP=$(create test/seal/mocks/MockERC20.sol:MockPermitERC20)
send "$MANAGER" "$POOL" 'registerPosition(address,uint256)' "$TOKP" 0 >/dev/null
send "$ALICE" "$TOKP" 'mint(address,uint256)' "$DAVE" "1000$E18" >/dev/null
SP_POS=$(cast to-dec "$(pos "$TOKP" 0)")
words="$WORK/recovery.words"
jq -r .keys.phrase "$ROOT/clients/memo/vectors/xwing-vectors.json" >"$words"
SP_PRE=$("$CLI" note --words "$words" --pool "$POOL" --chain-id "$CHAIN_ID" --out "$WORK/dave-p.json")
SP_HINT=$(jq -er .depositHint "$WORK/dave-p.json")
SP_AMOUNT="100$E18"; SP_MAXFEE="2$E18"; SP_FEE="1$E18"; SP_DEADLINE=$(( $(now) + 3600 ))
SP_REQ="($DAVE,$SP_POS,$SP_AMOUNT,$SP_PRE,0,$MEMO,$SP_HINT,$RELAYER,$SP_MAXFEE,0,$SP_DEADLINE)"
SP_TUPLE='(address,uint256,uint256,bytes32,uint256,bytes32,bytes32,address,uint256,uint256,uint256)'
# Dave's wallet signs the deposit and the permit as EIP-712 typed data.
typed() { # NAME VERSION CONTRACT PRIMARY TYPE_FIELDS MESSAGE (JSON fragments)
  printf '{"types":{"EIP712Domain":[{"name":"name","type":"string"},{"name":"version","type":"string"},{"name":"chainId","type":"uint256"},{"name":"verifyingContract","type":"address"}],"%s":%s},"primaryType":"%s","domain":{"name":"%s","version":"%s","chainId":%s,"verifyingContract":"%s"},"message":%s}' \
    "$4" "$5" "$4" "$1" "$2" "$CHAIN_ID" "$3" "$6"
}
typed "Seal Deposit" 1 "$DEPOSITS" DepositRequest \
  '[{"name":"owner","type":"address"},{"name":"position","type":"uint256"},{"name":"amount","type":"uint256"},{"name":"precommitment","type":"bytes32"},{"name":"minShares","type":"uint256"},{"name":"memoHash","type":"bytes32"},{"name":"hint","type":"bytes32"},{"name":"executor","type":"address"},{"name":"maxFee","type":"uint256"},{"name":"nonce","type":"uint256"},{"name":"deadline","type":"uint256"}]' \
  "{\"owner\":\"$DAVE\",\"position\":\"$SP_POS\",\"amount\":\"$SP_AMOUNT\",\"precommitment\":\"$SP_PRE\",\"minShares\":\"0\",\"memoHash\":\"$MEMO\",\"hint\":\"$SP_HINT\",\"executor\":\"$RELAYER\",\"maxFee\":\"$SP_MAXFEE\",\"nonce\":\"0\",\"deadline\":\"$SP_DEADLINE\"}" \
  >"$WORK/sponsored.json"
SP_SIG=$(cast wallet sign --private-key "$DAVE_KEY" --data --from-file "$WORK/sponsored.json")
# The adapter's digest is the wallet's EIP-712 digest (same deterministic signature).
SP_DIGEST=$(call "$DEPOSITS" "depositDigest($SP_TUPLE)(bytes32)" "$SP_REQ")
eq "$(cast wallet sign --private-key "$DAVE_KEY" --no-hash "$SP_DIGEST")" "$SP_SIG" "depositDigest is the EIP-712 digest"
typed "Permit token" 1 "$TOKP" Permit \
  '[{"name":"owner","type":"address"},{"name":"spender","type":"address"},{"name":"value","type":"uint256"},{"name":"nonce","type":"uint256"},{"name":"deadline","type":"uint256"}]' \
  "{\"owner\":\"$DAVE\",\"spender\":\"$DEPOSITS\",\"value\":\"$SP_AMOUNT\",\"nonce\":\"0\",\"deadline\":\"$SP_DEADLINE\"}" \
  >"$WORK/permit.json"
SP_PERMIT=$(cast wallet sign --private-key "$DAVE_KEY" --data --from-file "$WORK/permit.json")
DAVE_ETH=$(cast balance --rpc-url "$RPC" "$DAVE")
SP_SIGFN="deposit($SP_TUPLE,uint256,bytes,bytes)"
tx=$(send "$RELAYER" "$DEPOSITS" "$SP_SIGFN" "$SP_REQ" "$SP_FEE" "$SP_SIG" "$SP_PERMIT")
must_succeed "sponsored deposit (relayed)" "$tx"
rc=$(cast receipt --rpc-url "$RPC" --json "$tx" | jq -c --arg t "$DEP_TOPIC" '.logs[] | select(.topics[0] == $t)')
SP_CM=$("$CLI" deposit --note "$WORK/dave-p.json" --token "$TOKP" --mode 0 --shares 99$E18 --out "$WORK/dave-p.json" | jq -r .cm)
eq "$SP_CM" "$(jq -r '.topics[2]' <<<"$rc")" "sponsored deposit: Dave's note (99 shares)"
eq "$(bal "$TOKP" "$DAVE")" "900$E18" "Dave debited the amount"
eq "$(cast balance --rpc-url "$RPC" "$DAVE")" "$DAVE_ETH" "Dave spent no ETH"
eq "$(bal "$TOKP" "$RELAYER")" "1$E18" "relayer paid the fee (a fresh token)"
eq "$(bal "$TOKP" "$DEPOSITS")" "0" "adapter keeps nothing"
eq "$(call "$TOKP" 'allowance(address,address)(uint256)' "$DEPOSITS" "$POOL")" "0" "adapter allowance to the pool"
cast calldata "$SP_SIGFN" "$SP_REQ" "$SP_FEE" "$SP_SIG" "$SP_PERMIT" >"$WORK/sponsored.hex"
must_revert "replayed sponsored deposit" 'InvalidNonce()' "$RELAYER" "$DEPOSITS" 0 "$WORK/sponsored.hex"

log "transfer: Alice -> Bob 300 tokenA (private)"
BOB_PRE=$("$CLI" note --out "$WORK/bob-key.json")
sync
prove "$WORK/transfer.json" --in "$WORK/alice-a.json" --to-pre "$BOB_PRE" --to-shares "300$E18" \
  --change-out "$WORK/alice-a-change.json" --expiry "$EXPIRY"
POOL_A=$(bal "$TOKA" "$POOL")
must_succeed "transfer (self-submitted)" "$(submit "$ALICE" "$WORK/transfer.json")"
eq "$(bal "$TOKA" "$POOL")" "$POOL_A" "transfer moves no tokens"
eq "$(spent "$WORK/transfer.json" 0)" "true" "transfer nf0"
BOB_CM=$("$CLI" deposit --note "$WORK/bob-key.json" --token "$TOKA" --mode 0 --shares "300$E18" --out "$WORK/bob-a.json" | jq -r .cm)
eq "$BOB_CM" "$(jq -r '.cm[0]' "$WORK/transfer.json")" "Bob's note"

log "withdraw: Bob 200 tokenA through the relayer (fee 5)"
sync
prove "$WORK/withdraw.json" --in "$WORK/bob-a.json" --public-out "200$E18" --recipient "$BOB_OUT" \
  --relayer "$RELAYER" --fee "5$E18" --change-out "$WORK/bob-a-change.json" --expiry "$EXPIRY"
RELAYER_A=$(bal "$TOKA" "$RELAYER")
must_succeed "withdraw ERC-20 idle (relayed, fee)" "$(submit "$RELAYER" "$WORK/withdraw.json")"
eq "$(bal "$TOKA" "$BOB_OUT")" "195$E18" "Bob's payout"
eq "$(python3 -c "print($(bal "$TOKA" "$RELAYER") - $RELAYER_A)")" "5$E18" "relayer fee"

log "reclaimable: Alice pays Bob 50 tokenA as a pending note, relayed, private relayer fee 1 tokenA"
ALICE_PK=$(jq -r .pk "$WORK/alice-a-change.json")
BOB_PK=$(jq -r .pk "$WORK/bob-key.json")
RELAYER_PRE=$("$CLI" note --out "$WORK/relayer-key.json")
pending_pair() { # NAME: Alice's (refund) and Bob's (claim) copies of one pending note; prints pendPre
  local pre
  pre=$("$CLI" pending --key "$WORK/alice-a-change.json" --recipient-pk "$BOB_PK" --out "$WORK/alice-$1.json")
  eq "$("$CLI" pending --key "$WORK/bob-key.json" --refund-pk "$ALICE_PK" \
    --rho "$(jq -r '.rho | join(",")' "$WORK/alice-$1.json")" --out "$WORK/bob-$1.json")" "$pre" "$1: both copies"
  echo "$pre"
}
PEND1=$(pending_pair pend1)
sync
prove "$WORK/pay1.json" --in "$WORK/alice-a-change.json" --to-pre "$PEND1" --to-shares "50$E18" \
  --fee-pre "$RELAYER_PRE" --fee-shares "1$E18" --relayer "$RELAYER" \
  --change-out "$WORK/alice-a-change2.json" --expiry "$EXPIRY"
must_succeed "transfer, relayed, private fee note (pending)" "$(submit "$RELAYER" "$WORK/pay1.json")"
for who in alice bob; do
  eq "$("$CLI" deposit --note "$WORK/$who-pend1.json" --token "$TOKA" --mode 0 --shares "50$E18" \
    --out "$WORK/$who-pend1.json" | jq -r .cm)" "$(jq -r '.cm[0]' "$WORK/pay1.json")" "pending note ($who's copy)"
done
eq "$("$CLI" deposit --note "$WORK/relayer-key.json" --token "$TOKA" --mode 0 --shares "1$E18" \
  --out "$WORK/relayer-fee.json" | jq -r .cm)" "$(jq -r '.cm[2]' "$WORK/pay1.json")" "relayer's private fee note"

log "reclaimable: Bob claims at once; the relayer spends its fee note"
sync
prove "$WORK/claim1.json" --in "$WORK/bob-pend1.json" --change-out "$WORK/bob-claimed.json" --expiry "$EXPIRY"
must_succeed "claim (recipient, immediately)" "$(submit "$RELAYER" "$WORK/claim1.json")"
eq "$(spent "$WORK/claim1.json" 0)" "true" "claim nf"
prove "$WORK/fee-out.json" --in "$WORK/relayer-fee.json" --public-out "1$E18" --recipient "$RELAYER" --expiry "$EXPIRY"
RELAYER_A=$(bal "$TOKA" "$RELAYER")
must_succeed "relayer withdraws its private fee" "$(submit "$RELAYER" "$WORK/fee-out.json")"
eq "$(python3 -c "print($(bal "$TOKA" "$RELAYER") - $RELAYER_A)")" "1$E18" "relayer's fee paid out"

log "reclaimable: Alice pays Bob 20 tokenA pending; unclaimed, she refunds after 7 days"
PEND2=$(pending_pair pend2)
sync
prove "$WORK/pay2.json" --in "$WORK/alice-a-change2.json" --to-pre "$PEND2" --to-shares "20$E18" \
  --change-out "$WORK/alice-a-change3.json" --expiry "$EXPIRY"
must_succeed "transfer (pending, self-submitted)" "$(submit "$ALICE" "$WORK/pay2.json")"
for who in alice bob; do
  "$CLI" deposit --note "$WORK/$who-pend2.json" --token "$TOKA" --mode 0 --shares "20$E18" --out "$WORK/$who-pend2.json" >/dev/null
done
sync
cp "$WORK/leaves.txt" "$WORK/leaves-pend2.txt" # the root committed now, with the pending note
prove "$WORK/refund-early.json" --in "$WORK/alice-pend2.json" --refund 1 --change-out "$WORK/alice-refunded.json" --expiry "$EXPIRY"
must_revert "refund before 7 days" 'RefundTooEarly()' "$ALICE" "$POOL" 0 "$(transact_data "$WORK/refund-early.json")"
cast rpc --rpc-url "$RPC" evm_increaseTime $((7 * 86400)) >/dev/null
cast rpc --rpc-url "$RPC" evm_mine >/dev/null
# Against the root committed 7 days ago (its leaves), not the current one.
M=$(memo)
"$CLI" transact --leaves "$WORK/leaves-pend2.txt" --chain-id "$CHAIN_ID" --pool "$POOL" --memo "$M" \
  --out "$WORK/refund.json" --in "$WORK/alice-pend2.json" --refund 1 --change-out "$WORK/alice-refunded.json" \
  --expiry "$EXPIRY" >>"$LOG"
memo_check "$WORK/refund.json" "$M"
must_succeed "refund (sender, after 7 days)" "$(submit "$ALICE" "$WORK/refund.json")"
prove "$WORK/claim2.json" --in "$WORK/bob-pend2.json" --expiry "$EXPIRY"
must_revert "claim after the refund" 'AlreadySpent()' "$RELAYER" "$POOL" 0 "$(transact_data "$WORK/claim2.json")"
prove "$WORK/refund-wrong.json" --in "$WORK/alice-pend1.json" --refund 1 --expiry "$EXPIRY"
must_revert "refund after the claim" 'AlreadySpent()' "$ALICE" "$POOL" 0 "$(transact_data "$WORK/refund-wrong.json")"

log "yield: Aave index +10%, Alice withdraws her Aave note"
send "$ALICE" "$AAVE" 'setLiquidityIndex(address,uint256)' "$TOKA" 1100000000000000000000000000 >/dev/null
send "$ALICE" "$TOKA" 'mint(address,uint256)' "$AAVE" "51$E18" >/dev/null # interest repaid
sync
AAVE_SHARES=$(jq -r .shares "$WORK/alice-aave.json")
prove "$WORK/aave.json" --in "$WORK/alice-aave.json" --public-out "$AAVE_SHARES" --recipient "$ALICE_OUT" --expiry "$EXPIRY"
must_succeed "withdraw ERC-20 Aave (all shares)" "$(submit "$ALICE" "$WORK/aave.json")"
GOT=$(bal "$TOKA" "$ALICE_OUT")
ge "$GOT" "549999999999000000000" "Aave payout with yield"
ge "550$E18" "$GOT" "Aave payout at most deposit + 10%"
log "  Aave payout $GOT (deposited 500$E18)"

log "fill fee: the manager schedules 10 bps, 14 days pass, anyone activates it"
must_succeed "setFee (schedule 10 bps)" "$(send "$MANAGER" "$INTENTS" 'setFee(uint16)' 10)"
cast calldata 'activateFee()' >"$WORK/activate.hex"
must_revert "fee activation before 14 days" 'FeeNotReady(uint64)' "$RELAYER" "$INTENTS" 0 "$WORK/activate.hex"
cast rpc --rpc-url "$RPC" evm_increaseTime $((14 * 86400)) >/dev/null
cast rpc --rpc-url "$RPC" evm_mine >/dev/null
must_succeed "activateFee (anyone)" "$(send "$RELAYER" "$INTENTS" 'activateFee()')"
eq "$(call "$INTENTS" 'feeBps()(uint16)')" "10" "fee in force"

log "intent: Alice sells 400 tokenA for ETH, a solver fills (credit + 10 bps fee)"
RECV_PRE=$("$CLI" note --key "$WORK/alice-a.json" --out "$WORK/alice-recv.json")
T0=$(( $(now) + 10 ))
SELL_POS=$(pos "$TOKA" 0)
NONCE=$(cast keccak "intent $(date +%s%N) $RANDOM")
TERMS=("$SELL_POS" "400$E18" 0x0 300000000000000000 200000000000000000 "$T0" "$((T0 + 1000))" "$EXPIRY" "$RECV_PRE" "$NONCE")
IH=$("$CLI" intent-hash --chain-id "$CHAIN_ID" --adapter "$INTENTS" --sell-position "${TERMS[0]}" --sell-shares "${TERMS[1]}" \
  --buy-position "${TERMS[2]}" --start "${TERMS[3]}" --end "${TERMS[4]}" --auction-start "${TERMS[5]}" \
  --auction-end "${TERMS[6]}" --expires "${TERMS[7]}" --receive-pre "${TERMS[8]}" --nonce "${TERMS[9]}")
TUPLE="($(IFS=,; echo "${TERMS[*]}"))"
eq "$(call "$INTENTS" 'intentHash((uint256,uint128,uint256,uint128,uint128,uint64,uint64,uint64,bytes32,bytes32))(bytes32)' "$TUPLE")" "$IH" "intentHash (Rust = Solidity)"
sync
prove "$WORK/intent.json" --in "$WORK/alice-a-change3.json" --public-out "400$E18" --recipient "$INTENTS" \
  --action-hash "$IH" --expiry "$EXPIRY" --change-out "$WORK/alice-a-change4.json"
python3 -c "import json; t='$TUPLE'[1:-1].split(','); print(','.join(hex(int(x,16)) if x.startswith('0x') else hex(int(x)) for x in t))" >"$WORK/terms.txt"
FILL_SEL=$(cast sig 'fill(((uint256,uint128,uint256,uint128,uint128,uint64,uint64,uint64,bytes32,bytes32),bytes,uint256[76],bytes32,bytes32)[],bytes)')
$CD fill "$FILL_SEL" "$WORK/intent.json" "$(cat "$WORK/terms.txt")" >"$WORK/fill.hex"
# Halfway through the auction: 0.3 -> 0.2 ETH, so a credit of 0.25 ETH; the solver pays
# 0.25025 ETH (10 bps fee, kept by the adapter) and sends 0.26 ETH: 0.00975 ETH is refunded.
cast rpc --rpc-url "$RPC" evm_setNextBlockTimestamp $((T0 + 500)) >/dev/null
SOLVER_A=$(bal "$TOKA" "$SOLVER")
SOLVER_ETH=$(cast balance --rpc-url "$RPC" "$SOLVER")
TX=$(send_data "$SOLVER" "$INTENTS" 260000000000000000 "$WORK/fill.hex")
must_succeed "intent fill (fee on, 1 proof, solver pays ETH)" "$TX"
eq "$(python3 -c "print($(bal "$TOKA" "$SOLVER") - $SOLVER_A)")" "400$E18" "solver received the sold tokens"
FILL_COST=$(python3 -c "print($(gas_of "$TX") * $(cast receipt --rpc-url "$RPC" "$TX" effectiveGasPrice | awk '{print $1}'))")
eq "$(python3 -c "print($SOLVER_ETH - $(cast balance --rpc-url "$RPC" "$SOLVER") - $FILL_COST)")" "250250000000000000" "solver paid credit + fee"
eq "$(call "$INTENTS" 'accruedFees(address)(uint256)' "$ZERO")" "250000000000000" "accrued ETH fee"
eq "$(cast balance --rpc-url "$RPC" "$INTENTS")" "250000000000000" "the adapter holds only the fee"
RC=$(cast receipt --rpc-url "$RPC" --json "$TX" | jq -c --arg t "$DEP_TOPIC" '.logs[] | select(.topics[0] == $t)')
eq "$(cast to-dec "0x$(jq -r '.data[130:194]' <<<"$RC")")" "250000000000000000" "bought shares"
RECV_CM=$("$CLI" deposit --note "$WORK/alice-recv.json" --token "$ZERO" --mode 0 --shares 250000000000000000 --out "$WORK/alice-recv.json" | jq -r .cm)
eq "$RECV_CM" "$(jq -r '.topics[2]' <<<"$RC")" "Alice's bought note"
MANAGER_ETH=$(cast balance --rpc-url "$RPC" "$MANAGER")
must_succeed "claimFees (ETH, anyone; pays the manager)" "$(send "$SOLVER" "$INTENTS" 'claimFees(address)' "$ZERO")"
eq "$(python3 -c "print($(cast balance --rpc-url "$RPC" "$MANAGER") - $MANAGER_ETH)")" "250000000000000" "manager received the fee"
eq "$(cast balance --rpc-url "$RPC" "$INTENTS")" "0" "adapter empty after the claim"
must_succeed "setFee (decrease to 0, immediate)" "$(send "$MANAGER" "$INTENTS" 'setFee(uint16)' 0)"
eq "$(call "$INTENTS" 'feeBps()(uint16)')" "0" "fee back to 0"

log "RFQ: Alice pays 0.5 ETH to Carol, Carol pays 800 tokenB to Alice"
CAROL_RECV=$("$CLI" note --key "$WORK/carol-b.json" --out "$WORK/carol-recv.json")
ALICE_RECV=$("$CLI" note --key "$WORK/alice-eth.json" --out "$WORK/alice-recv-b.json")
TAKER_NOTE=$("$CLI" deposit --pre "$CAROL_RECV" --token "$ZERO" --mode 0 --shares "$HALF" | jq -r .cm)
MAKER_NOTE=$("$CLI" deposit --pre "$ALICE_RECV" --token "$TOKB" --mode 0 --shares "800$E18" | jq -r .cm)
RNONCE=$(cast keccak "rfq $(date +%s%N) $RANDOM")
TH=$("$CLI" trade-hash --chain-id "$CHAIN_ID" --adapter "$RFQ" --maker-note "$MAKER_NOTE" --taker-note "$TAKER_NOTE" --deadline "$EXPIRY" --nonce "$RNONCE")
eq "$(call "$RFQ" 'tradeHash(bytes32,bytes32,uint256,bytes32)(bytes32)' "$MAKER_NOTE" "$TAKER_NOTE" "$EXPIRY" "$RNONCE")" "$TH" "tradeHash (Rust = Solidity)"
sync
prove "$WORK/maker.json" --in "$WORK/alice-eth.json" --to-pre "$CAROL_RECV" --to-shares "$HALF" \
  --recipient "$RFQ" --action-hash "$TH" --expiry "$EXPIRY"
prove "$WORK/taker.json" --in "$WORK/carol-b.json" --to-pre "$ALICE_RECV" --to-shares "800$E18" \
  --recipient "$RFQ" --action-hash "$TH" --expiry "$EXPIRY"
SETTLE_SEL=$(cast sig 'settle((bytes,uint256[76],address,uint256,bytes32,bytes32),(bytes,uint256[76],address,uint256,bytes32,bytes32),(bytes32,bytes32,uint256,bytes32))')
$CD settle "$SETTLE_SEL" "$WORK/maker.json" "$WORK/taker.json" "$MAKER_NOTE" "$TAKER_NOTE" "$EXPIRY" "$RNONCE" >"$WORK/settle.hex"
POOL_ETH=$(cast balance --rpc-url "$RPC" "$POOL")
must_succeed "RFQ settle (2 proofs)" "$(send_data "$CAROL" "$RFQ" 0 "$WORK/settle.hex")"
eq "$(cast balance --rpc-url "$RPC" "$POOL")" "$POOL_ETH" "RFQ moves no ETH"
for f in maker taker; do for i in 0 1; do eq "$(spent "$WORK/$f.json" "$i")" "true" "$f nf$i"; done; done
eq "$(jq -r '.cm[0]' "$WORK/maker.json")" "$TAKER_NOTE" "maker leg pays Carol's note"
eq "$(jq -r '.cm[0]' "$WORK/taker.json")" "$MAKER_NOTE" "taker leg pays Alice's note"

log "Carol withdraws the 0.5 ETH she received (relayed, fee 0.01 ETH)"
"$CLI" deposit --note "$WORK/carol-recv.json" --token "$ZERO" --mode 0 --shares "$HALF" --out "$WORK/carol-eth.json" >/dev/null
sync
prove "$WORK/carol-w.json" --in "$WORK/carol-eth.json" --public-out "$HALF" --recipient "$CAROL_OUT" \
  --relayer "$RELAYER" --fee 10000000000000000 --expiry "$EXPIRY"

log "replay and redirect must revert"
must_revert "redirected withdraw (another recipient)" 'ContextMismatch()' "$RELAYER" "$POOL" 0 \
  "$(transact_data "$WORK/carol-w.json" 0x000000000000000000000000000000000000dEaD)"
must_succeed "withdraw ETH idle (relayed, fee)" "$(submit "$RELAYER" "$WORK/carol-w.json")"
eq "$(cast balance --rpc-url "$RPC" "$CAROL_OUT")" "490000000000000000" "Carol's payout"
must_revert "replayed withdraw" 'AlreadySpent()' "$RELAYER" "$POOL" 0 "$(transact_data "$WORK/carol-w.json")"
must_revert "replayed transfer" 'AlreadySpent()' "$ALICE" "$POOL" 0 "$(transact_data "$WORK/transfer.json")"
must_revert "replayed intent fill" 'AlreadySpent()' "$SOLVER" "$INTENTS" 300000000000000000 "$WORK/fill.hex"
must_revert "replayed RFQ settle" 'AlreadySpent(bytes32)' "$CAROL" "$RFQ" 0 "$WORK/settle.hex"
# An intent's proof runs only for its terms: a lower floor changes intentHash, so its ctx.
LOWER=$(python3 -c "t=open('$WORK/terms.txt').read().strip().split(','); t[4]=hex(int(t[4],16)-1); print(','.join(t))")
$CD fill "$FILL_SEL" "$WORK/intent.json" "$LOWER" >"$WORK/fill-bad.hex"
must_revert "intent with changed terms" 'ContextMismatch()' "$SOLVER" "$INTENTS" 300000000000000000 "$WORK/fill-bad.hex"
eq "$(cast balance --rpc-url "$RPC" "$CAROL_OUT")" "490000000000000000" "no funds moved by the reverts"

log "consolidation: 3 tokenA notes of one key -> 1 (relayed), then a withdraw of the merged note"
deposit "$WORK/alice-c0.json" "$TOKA" 0 "100$E18" "$ALICE" "deposit ERC-20 idle (to merge, 1/3)"
deposit "$WORK/alice-c1.json" "$TOKA" 0 "200$E18" "$ALICE" "deposit ERC-20 idle (to merge, 2/3)" "$WORK/alice-c0.json"
deposit "$WORK/alice-c2.json" "$TOKA" 0 "300$E18" "$ALICE" "deposit ERC-20 idle (to merge, 3/3)" "$WORK/alice-c0.json"
sync
M=$(memo)
"$CLI" consolidate --in "$WORK/alice-c0.json" --in "$WORK/alice-c1.json" --in "$WORK/alice-c2.json" \
  --leaves "$WORK/leaves.txt" --chain-id "$CHAIN_ID" --pool "$POOL" --relayer "$RELAYER" --memo "$M" \
  --expiry "$EXPIRY" --merged-out "$WORK/alice-merged.json" --out "$WORK/consolidate.json" >>"$LOG"
memo_check "$WORK/consolidate.json" "$M"
jq -r .calldata "$WORK/consolidate.json" >"$WORK/consolidate.hex"
POOL_A=$(bal "$TOKA" "$POOL")
must_succeed "consolidate (third-party submitter, 3 notes + 5 dummies)" "$(send_data "$SOLVER" "$POOL" 0 "$WORK/consolidate.hex")"
for i in 0 1 2 3 4 5 6 7; do eq "$(spent "$WORK/consolidate.json" "$i")" "true" "consolidate nf$i"; done
eq "$(bal "$TOKA" "$POOL")" "$POOL_A" "consolidation moves no tokens"
must_revert "replayed consolidate" 'AlreadySpent()' "$RELAYER" "$POOL" 0 "$WORK/consolidate.hex"
sync
prove "$WORK/merged-w.json" --in "$WORK/alice-merged.json" --public-out "600$E18" --recipient "$MERGED_OUT" --expiry "$EXPIRY"
must_succeed "withdraw the merged note (600 tokenA)" "$(submit "$ALICE" "$WORK/merged-w.json")"
eq "$(bal "$TOKA" "$MERGED_OUT")" "600$E18" "merged note's payout"
eq "$(bal "$TOKA" "$POOL")" "$(python3 -c "print($POOL_A - 600 * 10**18)")" "pool tokenA after the merged withdraw"

log "two open orders: Alice splits a note and places two limit orders; one solver call fills both"
deposit "$WORK/alice-o.json" "$TOKA" 0 "200$E18" "$ALICE" "deposit ERC-20 idle (to split)"
sync
SPLIT_PRE=$("$CLI" note --key "$WORK/alice-o.json" --out "$WORK/alice-o1.json")
prove "$WORK/split.json" --in "$WORK/alice-o.json" --to-pre "$SPLIT_PRE" --to-shares "100$E18" \
  --change-out "$WORK/alice-o2.json" --expiry "$EXPIRY"
must_succeed "split a note in two (self-transfer)" "$(submit "$ALICE" "$WORK/split.json")"
"$CLI" deposit --note "$WORK/alice-o1.json" --token "$TOKA" --mode 0 --shares "100$E18" --out "$WORK/alice-o1.json" >/dev/null
sync
ORDERS=()
for k in 1 2; do
  PRICE=$((k * 100000000000000000)) # order k: 100 tokenA for k * 0.1 ETH
  OPRE=$("$CLI" note --key "$WORK/alice-o.json" --out "$WORK/alice-orecv$k.json")
  ONONCE=$(cast keccak "order $k $(date +%s%N) $RANDOM")
  OT=("$SELL_POS" "100$E18" 0x0 "$PRICE" "$PRICE" "$(now)" "$(now)" "$EXPIRY" "$OPRE" "$ONONCE")
  OIH=$("$CLI" intent-hash --chain-id "$CHAIN_ID" --adapter "$INTENTS" --sell-position "${OT[0]}" --sell-shares "${OT[1]}" \
    --buy-position "${OT[2]}" --start "${OT[3]}" --end "${OT[4]}" --auction-start "${OT[5]}" \
    --auction-end "${OT[6]}" --expires "${OT[7]}" --receive-pre "${OT[8]}" --nonce "${OT[9]}")
  prove "$WORK/order$k.json" --in "$WORK/alice-o$k.json" --public-out "100$E18" --recipient "$INTENTS" \
    --action-hash "$OIH" --expiry "$EXPIRY"
  OTUPLE="$(IFS=,; echo "${OT[*]}")"
  ORDERS+=("$WORK/order$k.json" "$(python3 -c "print(','.join(hex(int(x,16)) if x.startswith('0x') else hex(int(x)) for x in '$OTUPLE'.split(',')))")")
done
for i in 0 1; do
  [ "$(jq -r ".nf[$i]" "$WORK/order1.json")" != "$(jq -r ".nf[$i]" "$WORK/order2.json")" ] || fail "orders share nf$i"
done
$CD fill "$FILL_SEL" "${ORDERS[@]}" >"$WORK/fill2.hex"
SOLVER_A=$(bal "$TOKA" "$SOLVER")
TX=$(send_data "$SOLVER" "$INTENTS" 300000000000000000 "$WORK/fill2.hex")
must_succeed "intent fill (2 open orders, 2 proofs)" "$TX"
eq "$(python3 -c "print($(bal "$TOKA" "$SOLVER") - $SOLVER_A)")" "200$E18" "solver received both orders' tokens"
for k in 1 2; do for i in 0 1; do eq "$(spent "$WORK/order$k.json" "$i")" "true" "order $k nf$i"; done; done
FILLED=$(cast receipt --rpc-url "$RPC" --json "$TX" | jq --arg t "$(cast keccak 'IntentFilled(bytes32,address,uint256,uint256,uint256,uint256,uint256,uint256,bytes32)')" '[.logs[] | select(.topics[0] == $t)] | length')
eq "$FILLED" "2" "IntentFilled events"

log "rebuild a transfer's change and consolidated note from the words and pool logs"
deposit "$WORK/recovery-deposit.json" "$TOKA" 0 100 "$ALICE" "deposit for recovery" "" "$words"
sync
receiver=$("$CLI" note --out "$WORK/recovery-recipient.json")
prove "$WORK/recovery-transfer.json" --in "$WORK/recovery-deposit.json" --to-pre "$receiver" \
  --to-shares 30 --words "$words" --expiry "$EXPIRY" --change-out "$WORK/recovery-change.json"
must_succeed "transfer with a bound recovery hint" "$(submit "$ALICE" "$WORK/recovery-transfer.json")"
sync
"$CLI" consolidate --in "$WORK/recovery-change.json" --words "$words" --pool "$POOL" \
  --chain-id "$CHAIN_ID" --leaves "$WORK/leaves.txt" --expiry "$EXPIRY" \
  --merged-out "$WORK/recovery-merged.json" --out "$WORK/recovery-consolidate.json" >>"$LOG"
jq -r .calldata "$WORK/recovery-consolidate.json" >"$WORK/recovery-consolidate.hex"
must_succeed "consolidate with a bound recovery hint" "$(send_data "$ALICE" "$POOL" 0 "$WORK/recovery-consolidate.hex")"
sync
credit=$("$CLI" note --words "$words" --pool "$POOL" --chain-id "$CHAIN_ID" \
  --credit-for "$WORK/recovery-merged.json" --leaves "$WORK/leaves.txt" --out "$WORK/recovery-credit.json")
start=$(now)
nonce=$(cast keccak "recovery fill")
terms=("$SELL_POS" 50 0 25 25 "$start" "$start" "$EXPIRY" "$credit" "$nonce")
terms_csv=$(IFS=,; echo "${terms[*]}")
intent_hash=$(call "$INTENTS" 'intentHash((uint256,uint128,uint256,uint128,uint128,uint64,uint64,uint64,bytes32,bytes32))(bytes32)' "($terms_csv)")
prove "$WORK/recovery-intent.json" --in "$WORK/recovery-merged.json" --public-out 50 --recipient "$INTENTS" \
  --words "$words" --hint-op intent --action-hash "$intent_hash" --expiry "$EXPIRY" --change-out "$WORK/recovery-intent-change.json"
$CD fill "$FILL_SEL" "$WORK/recovery-intent.json" "$terms_csv" >"$WORK/recovery-fill.hex"
must_succeed "intent fill with a recoverable credit" "$(send_data "$SOLVER" "$INTENTS" 25 "$WORK/recovery-fill.hex")"
"$CLI" deposit --note "$WORK/recovery-credit.json" --token "$ZERO" --mode 0 --shares 25 --out "$WORK/recovery-credit.json" >>"$LOG"
# Sweep a funded CREATE2 address, then recover its note from the pool event.
factory=$(create src/contracts/seal/deposit-addresses/SealDepositAddressFactory.sol:SealDepositAddressFactory "$POOL")
sweep_pre=$("$CLI" note --words "$words" --pool "$POOL" --chain-id "$CHAIN_ID" --out "$WORK/recovery-sweep.json")
sweep_hint=$(jq -er .depositHint "$WORK/recovery-sweep.json")
terms_type='(uint256,bytes32,bytes32,uint128,uint16,address)'
terms="($(cast to-dec "$TOKA"),$sweep_pre,$sweep_hint,0,0,$ALICE)"
account=$(call "$factory" "addressOf($terms_type)(address)" "$terms")
send "$ALICE" "$TOKA" 'mint(address,uint256)' "$account" 9 >/dev/null
must_succeed "sweep with a bound recovery hint" "$(send "$RELAYER" "$factory" "sweep($terms_type,uint256)" "$terms" 0)"
"$CLI" deposit --note "$WORK/recovery-sweep.json" --token "$TOKA" --mode 0 --shares 9 --out "$WORK/recovery-sweep.json" >>"$LOG"
cast logs --rpc-url "$RPC" --from-block 0 --address "$POOL" --json >"$WORK/recovery-events.json"
python3 "$ROOT/scripts/hash-based/recovery-logs.py" "$WORK/recovery-events.json" >"$WORK/recovery-logs.json"
"$CLI" recover --pool "$POOL" --chain-id "$CHAIN_ID" --words "$words" \
  --logs "$WORK/recovery-logs.json" --out "$WORK/recovered.json" >>"$LOG"
eq "$(jq -r '[.notes[] | select(.spent) | .note.cm] | sort | join(",")' "$WORK/recovered.json")" \
  "$(jq -sr 'map(.cm) | sort | join(",")' "$WORK/recovery-deposit.json" "$WORK/recovery-change.json" "$WORK/recovery-merged.json")" "spent deposit, change and merged note recovered"
eq "$(jq -r '[.notes[] | select(.spent == false) | .note.cm] | sort | join(",")' "$WORK/recovered.json")" \
  "$(jq -sr 'map(.cm) | sort | join(",")' "$WORK/dave-p.json" "$WORK/recovery-sweep.json" "$WORK/recovery-intent-change.json" "$WORK/recovery-credit.json")" "sponsored deposit, swept note, intent change and bought shares recovered"

log "gas per transaction (receipt gasUsed):"
cat "$GAS" | tee -a "$LOG" >&2
log "PASS"
