#!/bin/sh
# Run from the repository root through make wallet-base or make wallet-ethereum.
set -eu
network=$1
case "$network" in
    base) chain=8453 port=48153 ;;
    ethereum) chain=1 port=48101 ;;
    *) echo 'Choose base or ethereum.' >&2; exit 1 ;;
esac

echo "Checking $network (chain $chain). This wallet uses real funds."
if [ ! -x node_modules/.bin/vite ]; then
    just install
fi
just build-web --target mainnet --network "$network"

# A later build in the same checkout must not switch a running preview's chain.
site=$(mktemp -d "$TMPDIR/seal-wallet-$network.XXXXXXXX")
trap 'rm -rf "$site"' EXIT
cp -R apps/web/dist/. "$site/"
cmp "config/$network/mainnet-config.json" "$site/mainnet-config.json"
export VITE_CONFIG_URL=/mainnet-config.json SEAL_WALLET_BUILD_NETWORK="$network"
echo "Verified $network (chain $chain). Back up your account before using funds."
node_modules/.bin/vite preview apps/web --host 127.0.0.1 --port "$port" --strictPort --outDir "$site"
