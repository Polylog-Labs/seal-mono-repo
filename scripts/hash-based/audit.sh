#!/usr/bin/env bash
# Acceptance audit of the seal pipeline (docs/SPEC.md):
#  1. no elliptic-curve or pairing code or dependency;
#  2. fixed seeds only in tests and in the fixture commands (never in the user-facing commands);
#  3. real proofs draw masks and salts from OS randomness (CLI and browser prover), and the
#     constructors that take mask and salt generators have only vetted callers (§2b);
#  4. every deployed contract under 24,576 bytes;
#  5. documents present.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
status=0
fail() { echo "AUDIT FAIL: $*"; status=1; }
ok() { echo "ok: $*"; }

OURS=(crates/seal-* seal-pool/packages/contracts/src/contracts/seal scripts/hash-based/e2e.sh scripts/hash-based/e2e-batch.sh scripts/hash-based/e2e-browser.sh scripts/hash-based/test-wasm.sh)
# Not in OURS: clients/memo, the client-side memo code (docs/SPEC.md §4.13). It seals envelopes with
# X-Wing (seal-pool-mono) in the wallet; nothing on chain or in the proofs uses it, and the seal
# crates never depend on it (the cargo tree check below).

# 1. Elliptic curves and pairings.
ec_curves='secp256k1|secp256r1|\bk256\b|\bp256\b|(alt[_-]?)?bn[_-]?[0-9]+|bls12|\bpairing|ecAdd|ecMul|ecPairing|groth16|\bkzg\b|ark_ec|ark-ec|\bblst\b'
ec="$ec_curves|ecrecover"
# ECDSA exception (docs/hash-based/SPEC.md §4.8): the files below may call the `ecrecover`
# builtin (precompile 0x01) to check an owner's wallet signature. That authorises a public wallet,
# which is already an ECDSA account; it never touches the proof system, the notes or their privacy.
# Only `ecrecover` is exempt there: every other curve or pairing name still fails in these files,
# and the pool, verifiers, hasher and every other source stay curve-free. Add a file here only with
# a SPEC section that says why.
#   DepositAdapter.sol: the sponsored deposit's wallet signature (SPEC §4.8, #18).
#   SealDepositAddress.sol: the deposit-address rescuer's EIP-712 signature, which only moves
#     tokens sent to the address by mistake (SPEC §4.12, #14).
ECDSA_ALLOWED=(
  seal-pool/packages/contracts/src/contracts/seal/adapters/DepositAdapter.sol
  seal-pool/packages/contracts/src/contracts/seal/deposit-addresses/SealDepositAddress.sol
)
ecdsa_ok() { local f; for f in "${ECDSA_ALLOWED[@]}"; do [ "$1" = "$f" ] && return 0; done; return 1; }
ec_bad=""
while IFS= read -r line; do
  [ -z "$line" ] && continue
  file=${line%%:*}
  if ecdsa_ok "$file" && ! printf '%s' "${line#*:*:}" | grep -qiE "$ec_curves"; then continue; fi
  ec_bad="$ec_bad$line"$'\n'
done < <(grep -rInE -i --exclude-dir=node_modules --exclude-dir=target "$ec" "${OURS[@]}" || true)
if [ -n "$ec_bad" ]; then
  printf '%s' "$ec_bad"; fail "elliptic-curve or pairing reference in our sources"
else ok "no EC/pairing references in ${OURS[*]} (ecrecover only in: ${ECDSA_ALLOWED[*]})"; fi
# Resolve the locked dependency graph before matching it. A failed cargo invocation must fail
# the audit, including when the matcher would otherwise see empty output.
dependency_tree() {
  (cd crates && cargo tree --locked -q -e normal --prefix none "$@")
}
tree=$(dependency_tree --workspace)
if grep -iE '^(ark-ec|ark-(bn|bls)[[:alnum:]_-]*|k256|p256|secp256k1|blst|bls12_381|halo2curves|pairing|bn) ' <<<"$tree"; then
  fail "the proof workspace depends on an EC/pairing crate"
else ok "no EC/pairing crates in the proof workspace"; fi
# The relayer's native verifier (seal-core with feature `verifier` alone, docs/SPEC.md §5.7) links
# no prover-only crate: no client, batch path, WASM bindings, rayon, KDF or postcard.
for features in verifier hash verifier,hash; do
  tree=$(dependency_tree -p seal-core --no-default-features --features "$features")
  if grep -E '^(seal-client|seal-agg|seal-wasm|p3-recursion|p3-circuit|wasm-bindgen|rayon|postcard|sha2|hkdf|pbkdf2|unicode-normalization) ' <<<"$tree"; then
    fail "seal-core's features $features pull a prover-only crate"
  else ok "seal-core with features $features links no prover-only crate"; fi
done
# Applies to every file in contracts/src, ECDSA_ALLOWED included: they reach 0x01 only through the
# `ecrecover` builtin, never by a raw staticcall.
if grep -rInE 'staticcall\([^,]*,\s*(0x0?[1678]|0x0?[bB]|0x1[01]|[1678])\s*,' seal-pool/packages/contracts/src/contracts/seal; then
  fail "precompile call in seal-pool/packages/contracts/src/contracts/seal"
else ok "no EC precompile calls in seal-pool/packages/contracts/src/contracts/seal"; fi

# 2. Fixed seeds: outside tests, only inside the functions listed below or on lines marked
#    as verification-only (an MMCS that never commits). The live proof entry points are
#    checked below for OS randomness.
# Fixture and test-vector commands (crates/seal-stark-cli/src/{fixture,verifier}.rs).
allowed_fixture='seeded_proof_config|fixture_pool|fixture_pool_consolidate'
allowed_verifier='vectors|fixture_direct'
# The batch commands (crates/seal-stark-cli/src/batch.rs): only the forge fixture is seeded.
allowed_batch='batch_fixture_transact'
# seal demo-batch (crates/seal-stark-cli/src/demo_batch.rs): `--seed` may fix the synthetic wallets
# (keys, blinds, deposits; never funded), only in wallet_rng; its proofs are checked below.
allowed_demo_batch='wallet_rng'
# Cargo integration tests and files with a crate/module-level test-only guard.
# A file-level guard is enforced by rustc for every item in the file.
test_only_source() {
  [[ "$1" =~ ^crates/[^/]+/tests/ ]] || [[ "$(head -n 1 "$1")" == '#![cfg(test)]' ]]
}
# A line inside the `#[cfg(test)] mod tests { ... }` that closes a file. rustc compiles every item
# of that module for tests only. After its opening line, the closing brace on the last line must be
# the only code at column zero, so no other item can follow or interrupt the module.
test_only_line() { # file line
  local start last
  start=$(grep -nxF 'mod tests {' "$1" | tail -1 | cut -d: -f1)
  [ -n "$start" ] && [ "$2" -gt "$start" ] || return 1
  [ "$(sed -n "$((start - 1))p" "$1")" = '#[cfg(test)]' ] || return 1
  last=$(awk 'END { print NR }' "$1")
  [ "$(awk -v s="$start" 'NR > s && /^[^ \t]/ { print NR ":" $0 }' "$1")" = "$last:}" ]
}
bad=""
while IFS= read -r line; do
  [ -z "$line" ] && continue
  file=${line%%:*}; rest=${line#*:}; n=${rest%%:*}
  test_only_source "$file" && continue
  fn=$(sed -n "1,${n}p" "$file" | grep -oE '^ *(pub(\(crate\))? )?fn [a-z_0-9]+' | tail -1 | sed -E 's/^ *(pub(\(crate\))? )?fn //')
  # Match each review annotation to its vetted file and function.
  case "$file:$fn:$line" in
    crates/seal-core/src/evm/shape.rs:of:*"audit-p3: shape only"*|\
    crates/seal-agg/src/cfg.rs:set_fri_private_data:*"audit-p3: verification only"*) continue ;;
    crates/seal-agg/src/evm/model.rs:opening_fold_matches_horner_for_all_remainders:*"StdRng::seed_from_u64(2); // audit-p3: verification only (test vectors)"|\
    crates/seal-agg/src/evm/model.rs:pairwise_fold_matches_lagrange_fold:*"StdRng::seed_from_u64(1); // audit-p3: verification only (test vectors)")
      # Both deterministic vectors start their respective Rust unit tests.
      if [[ $(sed -n "$((n - 2))p" "$file") == '    #[test]' &&
            $(sed -n "$((n - 1))p" "$file") == "    fn $fn() {" ]]; then continue; fi ;;
  esac
  if [ "$file" = "crates/seal-stark-cli/src/fixture.rs" ] && printf '%s' "$fn" | grep -qxE "$allowed_fixture"; then continue; fi
  if [ "$file" = "crates/seal-stark-cli/src/verifier.rs" ] && printf '%s' "$fn" | grep -qxE "$allowed_verifier"; then continue; fi
  if [ "$file" = "crates/seal-stark-cli/src/batch.rs" ] && printf '%s' "$fn" | grep -qxE "$allowed_batch"; then continue; fi
  if [ "$file" = "crates/seal-stark-cli/src/demo_batch.rs" ] && printf '%s' "$fn" | grep -qxE "$allowed_demo_batch"; then continue; fi
  case "$file:$fn" in
    crates/seal-agg/src/cfg.rs:for_verifier) continue ;;
    # Helpers of the browser prover's unit tests: they compare seeded proofs bit for bit.
    crates/seal-wasm/src/lib.rs:seeded_proof_here|crates/seal-wasm/src/lib.rs:path_witness)
      if test_only_line "$file" "$n"; then continue; fi ;;
  esac
  bad="$bad$line (in fn $fn)"$'\n'
done < <(grep -rnE 'seed_from_u64|from_seed|StdRng::seed' crates --include='*.rs' --exclude-dir=target || true)
if [ -n "$bad" ]; then fail "fixed seed outside tests and fixture commands:"; printf '%s' "$bad"; else ok "fixed seeds only in tests and fixture commands"; fi
# 2b. Trace injected mask and salt generators to the fixture commands or the
# production constructors. The deterministic verifier config is crate-private.
allowed_rng_ctor() { # file fn
  case "$1:$2" in
    crates/seal-core/src/config.rs:config_with_rngs|crates/seal-core/src/config.rs:config) return 0 ;;
    crates/seal-agg/src/cfg.rs:for_verifier|crates/seal-agg/src/cfg.rs:new_os) return 0 ;;
    crates/seal-stark-cli/src/batch.rs:batch_fixture_transact) return 0 ;;
    crates/seal-stark-cli/src/fixture.rs:seeded_proof_config) return 0 ;;
  esac
  return 1
}
bad_ctor=""
while IFS= read -r line; do
  [ -z "$line" ] && continue
  file=${line%%:*}; rest=${line#*:}; n=${rest%%:*}
  test_only_source "$file" && continue
  # The definitions themselves.
  if printf '%s' "${rest#*:}" | grep -qE '^ *(pub fn (config_with_rngs|pcs_with_rngs|with_rngs|config_with_memory|with_memory)|fn pcs_with_memory)\('; then continue; fi
  fn=$(sed -n "1,${n}p" "$file" | grep -oE '^ *(pub(\(crate\))? )?fn [a-z_0-9]+' | tail -1 | sed -E 's/^ *(pub(\(crate\))? )?fn //')
  if [[ "$line" == *InnerCfg::for_verifier* ]]; then
    case "$file:$fn" in
      crates/seal-agg/src/batch.rs:init|crates/seal-agg/src/child.rs:verify_client) continue ;;
    esac
  elif [[ "$line" == *with_memory\(* ]]; then
    # Exact forwarding sites and fresh generators for both browser memory modes.
    case "$file:$fn:${rest#*:}" in
      crates/seal-core/src/config.rs:config_with_rngs:*'self.config_with_memory(mask_rng, salt_rng, ProofMemory::Standard)'|\
      crates/seal-core/src/config.rs:config_with_memory:*'self.pcs_with_memory(mask_rng, salt_rng, memory),'|\
      crates/seal-core/src/config.rs:pcs_with_rngs:*'self.pcs_with_memory(mask_rng, salt_rng, ProofMemory::Standard)'|\
      crates/seal-agg/src/cfg.rs:with_rngs:*'Self::with_memory(p, mask_rng, salt_rng, ProofMemory::Standard)'|\
      crates/seal-wasm/src/lib.rs:direct_config:*'PROFILE.config_with_memory(rand::make_rng(), rand::make_rng(), memory)'|\
      crates/seal-wasm/src/lib.rs:prove_batch_with_memory:*'InnerCfg::with_memory(P100_BATCH.inner, rand::make_rng(), rand::make_rng(), memory);') continue ;;
    esac
  elif allowed_rng_ctor "$file" "$fn"; then
    continue
  elif [ "$file:$fn" = "crates/seal-wasm/src/lib.rs:seeded_proof_here" ] && test_only_line "$file" "$n"; then
    continue
  fi
  bad_ctor="$bad_ctor$line (in fn $fn)"$'\n'
done < <(grep -rnE '(config_with_rngs|pcs_with_rngs|with_rngs|config_with_memory|pcs_with_memory|(^|[^[:alnum:]_])with_memory|InnerCfg::for_verifier)\(' crates --include='*.rs' --exclude-dir=target || true)
if [ -n "$bad_ctor" ]; then fail "mask/salt generator constructor called outside the vetted entry points:"; printf '%s' "$bad_ctor"
else ok "mask/salt generators come from checked OS constructors, fixtures or verification-only code"; fi

# Every tests_*.rs module is compiled only under #[cfg(test)].
for f in $(find crates -path crates/target -prune -o -name 'tests_*.rs' -print); do
  m=$(basename "$f" .rs); lib="$(dirname "$f")/lib.rs"; [ -f "$lib" ] || lib="$(dirname "$f")/mod.rs"
  if ! grep -B1 -E "^mod $m;" "$lib" | grep -q '#\[cfg(test)\]'; then fail "$f is not a #[cfg(test)] module of $lib"; fi
done
# The batch client API owns its coins; check the proving constructor and its callers.
if sed -n '/^    fn prove_client(/,/^    }/p' crates/seal-agg/src/child.rs | grep -Fq 'Self::prove(&InnerCfg::new_os(p.inner), w)' \
  && sed -n '/^    fn padding_proof(/,/^    }/p' crates/seal-agg/src/child.rs | grep -Fq 'Self::padding_witness(&mut rand::make_rng())'; then
  ok "batch client and padding proving entry points draw fresh randomness"
else fail "batch client or padding entry point changed its randomness source"; fi
if sed -n '/^pub fn prove(/,/^}/p' crates/seal-stark-cli/src/batch.rs | grep -q 'prove_client(&p, &w)' \
  && sed -n '/^pub fn prove(/,/^}/p' crates/seal-stark-cli/src/batch.rs | grep -q 'rand::make_rng()' \
  && sed -n '/^pub fn note(/,/^}/p' crates/seal-stark-cli/src/batch.rs | grep -q 'rand::make_rng()'; then
  ok "seal batch-prove and batch-note use OS randomness"
else fail "seal batch-prove or batch-note does not use OS randomness"; fi

# seal-stark demo-batch: masks and salts of the client and padding proofs from OS randomness, and the
# wallets too unless --seed is given.
demo_batch=crates/seal-stark-cli/src/demo_batch.rs
if sed -n '/^fn run(/,/^}/p' "$demo_batch" | grep -q 'prove_client(&p, &wit)' \
  && sed -n '/^fn run(/,/^}/p' "$demo_batch" | grep -q 'padding_proof(&p)' \
  && sed -n '/^fn wallet_rng(/,/^}/p' "$demo_batch" | grep -q 'None => rand::make_rng()'; then
  ok "seal-stark demo-batch proves with OS randomness (wallets seeded only by --seed)"
else fail "seal-stark demo-batch: a seeded proof, or wallets not from OS randomness by default"; fi

# The user-facing commands: keys, blindings and proof configuration from OS randomness.
if sed -n '/^pub fn transact(/,/^}/p' crates/seal-stark-cli/src/transact.rs | grep -Fq '&p.config()' \
  && sed -n '/^pub fn transact(/,/^}/p' crates/seal-stark-cli/src/transact.rs | grep -q 'rand::make_rng()'; then
  ok "seal transact proves with OS randomness"
else fail "seal transact does not use OS randomness (Profile::config, rand::make_rng)"; fi
if sed -n '/^pub fn consolidate(/,/^}/p' crates/seal-stark-cli/src/consolidate.rs | grep -Fq '&p.config()' \
  && sed -n '/^pub fn consolidate(/,/^}/p' crates/seal-stark-cli/src/consolidate.rs | grep -q 'rand::make_rng()'; then
  ok "seal consolidate proves with OS randomness"
else fail "seal consolidate does not use OS randomness (Profile::config, rand::make_rng)"; fi
if sed -n '/^pub fn note(/,/^}/p' crates/seal-stark-cli/src/notes.rs | grep -q 'rand::make_rng()'; then
  ok "seal note draws from OS randomness"
else fail "seal note does not use rand::make_rng"; fi

# The browser prover (crates/seal-wasm, SPEC §7): all three paths use fresh masks and salts
# and rand::make_rng, whose getrandom backend on wasm32 is crypto.getRandomValues (wasm_js).
# The default wasm32 build has no rayon (single-threaded; rayon only with the `threads` feature).
wasm=crates/seal-wasm/src/lib.rs
if ! sed -n '/^fn direct_config(/,/^}/p' "$wasm" | grep -Fq 'PROFILE.config_with_memory(rand::make_rng(), rand::make_rng(), memory)'; then
  fail "seal-wasm direct_config must draw fresh masks and salts"
fi
for op in transact consolidate batch; do
  f="prove_${op}_with_memory"
  body=$(sed -n "/^fn $f(/,/^}/p" "$wasm")
  if [[ "$op" == batch ]]; then
    config='InnerCfg::with_memory(P100_BATCH.inner, rand::make_rng(), rand::make_rng(), memory)'
  else
    config="$op(&PROFILE, &direct_config(memory), &req, &mut rng)"
  fi
  if grep -Fq "$config" <<<"$body" && grep -Fq 'let mut rng: StdRng = rand::make_rng()' <<<"$body" \
    && sed -n "/^pub fn prove_${op}_json(/,/^}/p" "$wasm" | grep -Fq "$f(" \
    && sed -n "/^pub fn prove_${op}(/,/^}/p" "$wasm" | grep -Fq "$f("; then
    ok "seal-wasm $op proves with OS randomness"
  else fail "seal-wasm $op does not use the checked OS randomness path"; fi
done
if grep -qE '^getrandom = .*features = \["wasm_js"\]' crates/seal-wasm/Cargo.toml; then
  ok "seal-wasm draws randomness from crypto.getRandomValues (getrandom wasm_js)"
else fail "seal-wasm: getrandom without the wasm_js feature"; fi
tree=$(dependency_tree -p seal-wasm --target wasm32-unknown-unknown)
if grep -qE '^rayon ' <<<"$tree"; then
  fail "the wasm32 build of seal-wasm depends on rayon"
else ok "the default wasm32 build of seal-wasm is single-threaded (no rayon)"; fi

# 3. Profile::config: masks and salts from OS randomness.
if sed -n '/pub fn config(&self)/,/^    }/p' crates/seal-core/src/config.rs | grep -q 'make_rng::<StdRng>(), rand::make_rng::<StdRng>()'; then
  ok "Profile::config seeds masks and salts from OS randomness"
else fail "Profile::config does not use OS randomness"; fi

# 3b. Transact proofs use the same OS-randomness configuration.
if sed -n '/pub fn prove_transact</,/^}/p' crates/seal-core/src/prove.rs | grep -q 'prove(&profile.config(),'; then
  ok "prove_transact proves under Profile::config (OS randomness)"
else fail "prove_transact does not use Profile::config"; fi
if sed -n '/^pub fn demo_transact(/,/^}/p' crates/seal-stark-cli/src/demo.rs | grep -q 'rand::make_rng()'; then
  ok "seal demo-transact draws keys and blinds from OS randomness"
else fail "seal demo-transact does not use rand::make_rng"; fi

# 3c. Consolidation proofs too.
if sed -n '/pub fn prove_consolidate</,/^}/p' crates/seal-core/src/prove.rs | grep -q 'prove(&profile.config(),'; then
  ok "prove_consolidate proves under Profile::config (OS randomness)"
else fail "prove_consolidate does not use Profile::config"; fi
if sed -n '/^pub fn demo_consolidate(/,/^}/p' crates/seal-stark-cli/src/demo.rs | grep -q 'rand::make_rng()'; then
  ok "seal demo-consolidate draws keys and blinds from OS randomness"
else fail "seal demo-consolidate does not use rand::make_rng"; fi

# 4. Contract sizes (forge enforces code_size_limit = 24576).
SIZES="$ROOT/.local/hash-based/sizes.txt"
mkdir -p "$(dirname "$SIZES")"
if (cd seal-pool/packages/contracts && forge build --sizes src/contracts/seal >"$SIZES" 2>&1); then
  ok "all contracts under 24,576 bytes"
  grep -E '^\| (Poseidon1KB16|TransactVerifierP100T|TransactConstraintsP100T|TransactP100TData|SealPool|BatchSettlement|RootVerifierTransact16P100|ConsolidateVerifierP100T|ConsolidateConstraintsP100T|ConsolidateP100TData|DepositAdapter) ' "$SIZES" | cut -d'|' -f2,3 || true
else
  grep -E 'exceed|Error' "$SIZES"; fail "contract size"
fi

# 5. Documents.
for f in docs/hash-based/SPEC.md docs/hash-based/SOUNDNESS.md docs/hash-based/ZK.md docs/hash-based/OPEN_QUESTIONS.md docs/hash-based/RUST_STYLE.md; do
  [ -s "$f" ] && ok "$f" || fail "missing $f"
done

exit $status
