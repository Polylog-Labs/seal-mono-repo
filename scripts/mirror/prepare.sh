#!/bin/sh
# Called from the checkout by run.sh with an empty environment. Print only
# the absolute path of a complete package. Never source the relayer's .env.
set -eu
umask 077
case "$1" in
    testnet) network=sepolia ;;
    mainnet) network=ethereum ;;
    *) exit 2 ;;
esac
target=$1
deployment=$2
cache=$3
export LC_ALL=C
commit=$(git rev-parse --verify 'HEAD^{commit}')
site="$cache/$target-$commit"

# Compare complete public records, even on a cache hit. An arbitrary local
# deployment or fork must never inherit the repository's public wallet.
for name in "$target-config.json" relayer-pins.json; do
    expected=$(git rev-parse --verify "$commit:config/$network/$name")
    [ "$(git hash-object --no-filters -- "$deployment/$name")" = "$expected" ] || {
        echo "The selected deployment differs from the committed $network deployment." >&2
        exit 1
    }
done

# Recompute the whole list. Checking only listed hashes would miss files
# accidentally added to a cached copy before the next IPFS announcement.
verify_package() (
    test ! -L "$1" || exit 1
    cd "$1" || exit 1
    unexpected=$(find . ! -type f ! -type d -print -quit) || exit 1
    test -z "$unexpected" || exit 1
    cmp -s mirror.json site/mirror.json || exit 1
    cd site || exit 1
    # A complete package from another commit or network can also have valid hashes.
    record=.well-known/seal-build-inputs.json
    grep -Fqx '  "target": "'"$target"'",' "$record" || exit 1
    grep -Fqx '  "commit": "'"$commit"'",' "$record" || exit 1
    grep -Fqx '  "sourceModified": false,' "$record" || exit 1
    if command -v sha256sum >/dev/null; then
        find . -type f -exec sha256sum {} +
    else
        find . -type f -exec shasum -a 256 {} +
    fi | sed 's|  \./|  |' | sort -k2 | cmp -s - ../SHA256SUMS
)
if [ -e "$site" ] || [ -L "$site" ]; then
    if ! verify_package "$site"; then
        echo "Mirror cache failed verification. Move the damaged package aside and retry." >&2
        exit 1
    fi
    printf '%s\n' "$site"
    exit 0
fi

# Use a throwaway checkout, home and toolchain. The checkout contains
# committed files only, even when the operator has .env or local RPC files.
mkdir -p "$cache"
stage=$(mktemp -d "$cache/.build.XXXXXXXX")
scratch=
trap 'rm -r -- "$stage" ${scratch:+"$scratch"} </dev/null' EXIT
trap 'exit 1' INT TERM HUP
work=$stage
set --
if [ "$(id -u)" = 0 ]; then
    # The checkout can be under /root. Give the builder only a throwaway
    # workspace, never access to the service account or its home directory.
    scratch=$(mktemp -d /tmp/seal-wallet.XXXXXXXX)
    chmod 711 "$scratch"
    work="$scratch/build"
    mkdir "$work"
    set -- setpriv --reuid=nobody --regid="$(id -g nobody)" --clear-groups --no-new-privs
fi
echo "Preparing the $network wallet at $commit for Tor and IPFS." >&2
git init -q "$work/source"
git -C "$work/source" fetch -q --depth=1 --no-tags "$PWD" "$commit"
git -C "$work/source" checkout -q --detach FETCH_HEAD
if [ -n "$scratch" ]; then
    chown -hR nobody "$work"
fi
"$@" sh -s -- "$work" "$target" "$commit" < scripts/mirror/build.sh >&2
if [ -n "$scratch" ]; then
    # Copy into a launcher-owned directory before verifying and publishing.
    cp -RP "$work/package" "$stage/package"
fi

# A failed build leaves no selectable package. Only public files may be
# read by the service user when the launcher changes accounts.
verify_package "$stage/package"
chmod 755 "$cache"
chmod -R a+rX "$stage/package"
# Keep concurrent startup attempts from moving a second package inside
# a cache directory the first one has just published.
if [ "$(uname -s)" = Linux ]; then
    mv -T "$stage/package" "$site"
else
    mv "$stage/package" "$site"
fi
printf '%s\n' "$site"
