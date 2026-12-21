#!/bin/sh
# Starts the intent service for `make run`: prepares its database, then runs it in the foreground.
# For `make reset` it runs that command in the service's place.
#   run.sh PRIVATE_ENV_FILE [--testnet] [--subsidize]
#   run.sh PRIVATE_ENV_FILE reset [--execute ...]
# Set SEAL_TESTNET_RUN to the deployment directory, or install its files under config/sepolia.
# Started as root for a private environment another account owns, the service runs as that
# account, from a root-owned copy it can read, so its keys, journal and database keep their owner.
set -eu

env_file=$1
shift
# Let the service check the selected deployment after loading its private settings.
# An explicit --testnet still requires a supported Sepolia deployment.
case "${1:-}" in
    reset|--testnet) ;;
    *)
        case "${DISPENSER:-1}" in
            1) set -- --testnet-if-supported "$@" ;;
            0) ;;
            *) echo "DISPENSER must be 0 or 1." >&2; exit 1 ;;
        esac
        ;;
esac
root=$(pwd)
case "$env_file" in /*) ;; *) env_file="$root/$env_file" ;; esac
binary="$root/intent-service-rs/target/release/seal-intent-service"
run_dir=${SEAL_DEPLOYMENT_RUN:-${SEAL_TESTNET_RUN:-}}
saved_run=0
if [ -z "$run_dir" ]; then
    run_dir="$root/config/sepolia"
    if [ -f "$env_file" ] && grep -q '^SEAL_DEPLOYMENT_RUN=' "$env_file"; then saved_run=1; fi
fi
# The monitor compares this checkout label with the full commit in the release manifest.
SEAL_COMMIT=$(git -C "$root" rev-parse --verify HEAD 2>/dev/null || true)
export SEAL_COMMIT
# Prefer a selected site, published release or manual package. If none is
# available, build the committed wallet once for the selected deployment.
SEAL_MIRROR=${SEAL_MIRROR:-auto}
SEAL_SITE_RELEASE=${SEAL_SITE_RELEASE:-"$root/releases/site/release.json"}
SEAL_SITE_LOCAL=${SEAL_SITE_LOCAL:-}
if [ -z "$SEAL_SITE_LOCAL" ] && [ -f "$root/.local/site/mirror.json" ]; then
    SEAL_SITE_LOCAL="$root/.local/site"
fi
export SEAL_MIRROR SEAL_SITE_RELEASE SEAL_SITE_LOCAL

# The binary reads private settings as the service user. Only a fixed
# target name can cross into the build, never private configuration.
prepare_site() {
    case "$1" in
        testnet|mainnet) ;;
        "") return 0 ;;
        *) echo "Unexpected wallet build target." >&2; exit 1 ;;
    esac
    if site=$(cd "$root" && env -i PATH=/usr/local/bin:/usr/bin:/bin \
        sh scripts/mirror/prepare.sh "$1" "$2" "$3"); then
        SEAL_SITE_LOCAL=$site
    else
        echo "Wallet build unavailable. Check the deployment or set SEAL_SITE_DIR to a verified package." >&2
    fi
}

test -f "$env_file" || {
	echo "No $env_file. Run make init once to create the executor and its settings."
	exit 1
}
owner=$(stat -c %U "$env_file" 2>/dev/null || stat -f %Su "$env_file")

if [ "$(id -u)" -ne 0 ] || [ "$owner" = root ]; then
    if [ "$saved_run" = 1 ]; then
        run_dir=$("$binary" --env "$env_file" deployment-directory)
    fi
	if [ "${1:-}" = reset ]; then
		SEAL_TESTNET_RUN=$run_dir exec "$binary" --env "$env_file" "$@"
	fi
	SEAL_TESTNET_RUN=$run_dir "$binary" --env "$env_file" prepare-run
	target=$(SEAL_TESTNET_RUN=$run_dir "$binary" --env "$env_file" mirror-build-target)
	prepare_site "$target" "$run_dir" "$root/.local/mirrors"
	"$binary" --env "$env_file" postgres
	SEAL_TESTNET_RUN=$run_dir exec "$binary" --env "$env_file" run "$@"
fi

# Root, for another account's state. The copy lives where only root can write, so that account
# cannot redirect what root installs.
copy=/usr/local/lib/seal-intent-service
install -d -m 0755 "$copy" "$copy/run"
install -m 0755 "$binary" "$copy/seal-intent-service"
if [ "$saved_run" = 1 ]; then
    run_dir=$(cd "$copy" && runuser -u "$owner" -- "$copy/seal-intent-service" --env "$env_file" deployment-directory)
fi
for name in mainnet-config.json testnet-config.json relayer-pins.json summary.json; do
    if [ "$saved_run" = 1 ] && [ "$run_dir" != "$root/config/ethereum" ]; then
        # A user-selected source must be readable by that same account.
        if runuser -u "$owner" -- test -f "$run_dir/$name"; then
            runuser -u "$owner" -- cat -- "$run_dir/$name" > "$copy/run/$name.tmp"
            chmod 0644 "$copy/run/$name.tmp"
            mv "$copy/run/$name.tmp" "$copy/run/$name"
        else
            rm -f "$copy/run/$name"
        fi
    elif [ -f "$run_dir/$name" ]; then
		install -m 0644 "$run_dir/$name" "$copy/run/$name"
	else
		rm -f "$copy/run/$name"
	fi
done
# The mirror looks for the public signer policy and signed manifest beside the
# release record. Keep the three together when changing accounts. Never follow
# links to unrelated files or retain sidecars from the previous launch.
site_dir=$(dirname -- "$SEAL_SITE_RELEASE")
stage_release_file() {
	if [ -L "$1" ] || { [ -e "$1" ] && [ ! -f "$1" ]; }; then
		echo "Expected a regular public mirror release file." >&2
		exit 1
	fi
	if [ -f "$1" ]; then
		install -m 0644 "$1" "$copy/run/$2"
	else
		rm -f "$copy/run/$2"
	fi
}
stage_release_file "$SEAL_SITE_RELEASE" site-release.json
for name in release-signers.json release-manifest.json; do
	stage_release_file "$site_dir/$name" "$name"
done
# The measured gas quotes price. Without it (an empty path) they price each action's configured
# gas budget.
measured=
if [ -f "$root/config/measured-gas.json" ]; then
	install -m 0644 "$root/config/measured-gas.json" "$copy/run/measured-gas.json"
	measured="$copy/run/measured-gas.json"
else
	rm -f "$copy/run/measured-gas.json"
fi
# `seal`, which the relayer runs to prove: its Sepolia maker's trades and its fee-note claims.
# SEAL_CLI in the private environment names another binary.
cli=
if [ -f "$root/seal-cli/target/release/seal" ]; then
	install -m 0755 "$root/seal-cli/target/release/seal" "$copy/seal"
	cli="$copy/seal"
else
	rm -f "$copy/seal"
fi
# `seal-stark`, which checks and aggregates batch slots, and the 16-slot root key it aggregates
# with. SEAL_STARK_BIN and SEAL_BATCH_ROOT_KEY in the private environment name others.
stark=
if [ -f "$root/crates/target/release/seal-stark" ]; then
	install -m 0755 "$root/crates/target/release/seal-stark" "$copy/seal-stark"
	stark="$copy/seal-stark"
else
	rm -f "$copy/seal-stark"
fi
root_key=
if [ -f "$root/seal-pool/packages/contracts/test/fixtures/seal/batch/root16.key" ]; then
	install -m 0644 "$root/seal-pool/packages/contracts/test/fixtures/seal/batch/root16.key" "$copy/root16.key"
	root_key="$copy/root16.key"
else
	rm -f "$copy/root16.key"
fi
home=$(getent passwd "$owner" | cut -d: -f6)
cd "$copy"
as_owner() {
	runuser -u "$owner" -- env HOME="$home" SEAL_DEPLOYMENT_RUN="$copy/run" SEAL_TESTNET_RUN="$copy/run" SEAL_COMMIT="$SEAL_COMMIT" \
		SEAL_MEASURED_GAS="$measured" ${cli:+SEAL_CLI="$cli"} ${stark:+SEAL_STARK_BIN="$stark"} \
		${root_key:+SEAL_BATCH_ROOT_KEY="$root_key"} \
		SEAL_MIRROR="$SEAL_MIRROR" SEAL_SITE_RELEASE="$copy/run/site-release.json" \
		SEAL_SITE_LOCAL="$SEAL_SITE_LOCAL" "$copy/seal-intent-service" --env "$env_file" "$@"
}
if [ "${1:-}" = reset ]; then
	as_owner "$@"
	exit
fi
as_owner prepare-run
target=$(as_owner mirror-build-target)
prepare_site "$target" "$copy/run" "$copy/mirrors"
as_owner postgres
echo "Running the intent service as $owner, the owner of $env_file."
as_owner run "$@"
