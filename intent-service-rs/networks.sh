#!/bin/sh
# Run the supervisor as the account that owns all three environments.
# Each worker loads its own deployment and private state as that account.
set +x
set -eu
case "$1" in check-all|run-all|simplify-env) ;; *) exit 2 ;; esac
action=$1
directory=$2
shift 2
case "$directory" in /*) ;; *) directory="$PWD/$directory" ;; esac
case "${DISPENSER:-1}" in
    1) set -- --testnet-if-supported "$@" ;;
    0) ;;
    *) echo "DISPENSER must be 0 or 1." >&2; exit 1 ;;
esac

binary=intent-service-rs/target/release/seal-intent-service
SEAL_COMMIT=$(git rev-parse --verify HEAD 2>/dev/null || true)
export SEAL_COMMIT

# Filter while still in the checkout, which may be under /root. Never source
# .env or give the service account unrelated settings such as deployer keys.
launcher=$(id -u)
unset repo_signers
if [ -e .env ] || [ -L .env ]; then
    test -f .env && test ! -L .env || { echo "Expected a regular repository .env." >&2; exit 1; }
    access=$(stat -c '%u:%a' .env 2>/dev/null || stat -f '%u:%Lp' .env)
    case "$access" in
        "$launcher":600|"$launcher":400) ;;
        *) echo "Use a private repository .env owned by the launcher (chmod 600)." >&2; exit 1 ;;
    esac
    repo_signers=$(LC_ALL=C awk '
        /^[[:space:]]*(export[[:space:]]+)?SEAL_(MAINNET|ETHEREUM|BASE)_(EXECUTOR|SOLVER|RESERVE)_PRIVATE_KEY[[:space:]]*=/
    ' .env)
fi
if [ -n "${repo_signers:-}" ]; then
    set -- --mainnet-keys-stdin "$@"
fi
# Existing installations retain their directory. An ordinary user can start
# from a clean checkout without access to the system service account.
if [ "$launcher" != 0 ] && [ "$directory" = /var/lib/seal/networks ] && [ ! -d "$directory" ] && [ -z "${INTENT_NETWORKS_DIR:-}" ]; then
    directory="$HOME/.local/share/seal/networks"
fi
missing=0
owner=
for name in ethereum base sepolia; do
    file="$directory/$name.env"
    if [ ! -e "$file" ] && [ ! -L "$file" ]; then
        missing=$((missing+1))
        continue
    fi
    if [ ! -f "$file" ] || [ -L "$file" ]; then
        echo "Expected a regular $name.env in INTENT_NETWORKS_DIR." >&2
        exit 1
    fi
    uid=$(stat -c %u "$file" 2>/dev/null || stat -f %u "$file")
    if [ "$uid" = 0 ] || [ "$uid" != "${owner:-$uid}" ]; then
        echo "Use one non-root owner for ethereum.env, base.env and sepolia.env." >&2
        exit 1
    fi
    owner=$uid
done

case "$missing" in
    0) ;;
    3)
        if [ -z "${repo_signers:-}" ] || [ "$action" = simplify-env ]; then
            echo "Supply executor and solver keys in .env or select a provisioned INTENT_NETWORKS_DIR." >&2
            exit 1
        fi
        owner=$launcher
        if [ "$launcher" = 0 ]; then
            owner=$(id -u seal 2>/dev/null) || {
                echo "Start as a regular user, or create a dedicated seal account with a writable home." >&2
                exit 1
            }
            test "$owner" != 0
        fi ;;
    *) echo "Incomplete networks directory. Restore the missing worker files." >&2; exit 1 ;;
esac
if [ "$launcher" != 0 ]; then
    test "$launcher" = "$owner" || { echo "Run as the environment files' owner." >&2; exit 1; }
    set -- "$binary" "$action" "$directory" "$@"
else
    user=$(id -nu "$owner")
    home=$(getent passwd "$owner" | cut -d: -f6)
    test -n "$home"
    copy=/usr/local/lib/seal-intent-service/networks
    install -d -m 0755 "$copy" "$copy/config" "$copy/config/sepolia"
    install -m 0755 "$binary" "$copy/seal-intent-service"
    install -m 0644 config/measured-gas.json "$copy/config/"
    if [ "$missing" = 3 ]; then
        for name in ethereum base; do
            install -d -m 0755 "$copy/config/$name"
            install -m 0644 "config/$name/mainnet-config.json" "config/$name/relayer-pins.json" "$copy/config/$name/"
        done
    fi
    install -m 0644 config/sepolia/testnet-config.json config/sepolia/relayer-pins.json "$copy/config/sepolia/"
    if [ "$action" = run-all ]; then
        install -m 0755 seal-cli/target/release/seal crates/target/release/seal-stark "$copy/"
        install -m 0644 seal-pool/packages/contracts/test/fixtures/seal/batch/root16.key "$copy/"
    fi
    cd "$copy"
    set -- runuser -u "$user" -- env -i HOME="$home" PATH="$PATH" SEAL_COMMIT="$SEAL_COMMIT" \
        SEAL_CLI="$copy/seal" SEAL_STARK_BIN="$copy/seal-stark" SEAL_BATCH_ROOT_KEY="$copy/root16.key" \
        "$copy/seal-intent-service" "$action" "$directory" "$@"
fi

# No secret arguments or exports, including when runuser drops privileges.
exec "$@" <<KEYS
${repo_signers:-}
KEYS
