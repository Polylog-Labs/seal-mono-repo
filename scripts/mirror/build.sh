#!/bin/sh
# The unprivileged build step of prepare.sh. Its caller supplies a fresh
# checkout, a fixed target and the approved source commit.
set -eu
umask 077
test "$(id -u)" != 0
work=$1
target=$2
commit=$3
cd "$work/source"
export HOME="$work/home"
mkdir "$HOME"
# Use the pinned Node version without changing the system installation.
version=$(cat config/node-version)
if [ "$(node -v 2>/dev/null || :)" != "v$version" ] || ! command -v npm >/dev/null; then
    case $(uname -s)-$(uname -m) in
        Linux-x86_64) platform=linux-x64 ;;
        Linux-aarch64|Linux-arm64) platform=linux-arm64 ;;
        Darwin-x86_64) platform=darwin-x64 ;;
        Darwin-arm64) platform=darwin-arm64 ;;
        *) echo "Install Node $version and npm to build the wallet on this platform."; exit 1 ;;
    esac
    archive="node-v$version-$platform.tar.gz"
    expected=$(awk -v name="$archive" '$2 == name {print $1}' config/node-sha256)
    test "${#expected}" = 64
    curl -qfsSL --proto '=https' --proto-redir '=https' --connect-timeout 10 --max-time 180 \
        "https://nodejs.org/dist/v$version/$archive" -o "$work/node.tar.gz"
    actual=$( (sha256sum "$work/node.tar.gz" 2>/dev/null || shasum -a 256 "$work/node.tar.gz") | cut -d' ' -f1)
    test "$actual" = "$expected" || { echo "Node archive checksum mismatch."; exit 1; }
    tar -xzf "$work/node.tar.gz" -C "$work"
    export PATH="$work/node-v$version-$platform/bin:$PATH"
fi
test "$(node -v)" = "v$version"
# No third-party install hooks. The wallet's prebuild compiles its workers.
export VITE_DEPOSIT_SCREENING=false
npm --prefix config/npm ci --ignore-scripts --no-fund --no-audit --fetch-retries=1
node --experimental-strip-types scripts/build/link-workspace.ts
node --experimental-strip-types scripts/build/build-web.ts --target "$target"
node --experimental-strip-types scripts/mirror/package.ts --defer-cid --out "$work/package"
node -e 'const r = require(process.argv[1]); if (r.commit !== process.argv[2] || r.uncommittedSources) process.exit(1)' \
    "$work/package/release.json" "$commit"
