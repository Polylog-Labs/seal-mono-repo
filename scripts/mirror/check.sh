#!/usr/bin/env bash
# Read-only check on a relayer VPS. Compare both running mirrors with an
# independently verified site directory. Do not source the relayer's private .env.
set -euo pipefail
umask 077

full=false
if [[ ${1:-} = --all ]]; then
    full=true
    shift
fi
if [[ $# != 4 ]]; then
    echo "Usage: $0 [--all] SITE_DIR CID HOST.onion ONION_DIR" >&2
    exit 2
fi
site=${1%/}
cid=$2
host=$3
socket=${4%/}/socks
[[ $site = /* && -d $site && ! -L $site && $socket = /* && -S $socket ]] ||
    { echo "Use absolute paths to the site files and Tor state directory with its socks socket." >&2; exit 2; }
[[ $cid =~ ^b[a-z2-7]{58}$ && $host =~ ^[a-z2-7]{56}\.onion$ ]] ||
    { echo "Expected a base32 CIDv1 and a v3 onion hostname." >&2; exit 2; }

# A running Kubo node is required. Use its API explicitly, never initialize a
# second repository or read an operator's default gateway or proxy settings.
unset http_proxy HTTP_PROXY https_proxy HTTPS_PROXY all_proxy ALL_PROXY no_proxy NO_PROXY
kubo=("${SEAL_IPFS_BIN:-ipfs}" --api /ip4/127.0.0.1/tcp/5101)
[[ $("${kubo[@]}" pin ls -q --type=recursive "$cid") = "$cid" ]] ||
    { echo "The expected CID is not pinned." >&2; exit 1; }
[[ $("${kubo[@]}" add -r -Q --hidden --only-hash --cid-version=1 "$site") = "$cid" ]] ||
    { echo "The reference site differs from the expected CID." >&2; exit 1; }

tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
fetch() {
    # Ignore .curlrc and refuse redirects. No operator credentials go to either host.
    local status
    status=$(curl -q --silent --show-error --connect-timeout 15 --max-time 90 \
        --max-filesize 16777216 --output "$tmp/body" --dump-header "$tmp/headers" \
        --write-out '%{http_code}' "$@")
    [[ $status = 200 ]] || { echo "Mirror returned HTTP $status." >&2; exit 1; }
}

check() {
    local route=$1 file=$2
    fetch --noproxy '*' -H "Host: $cid.ipfs.localhost:8791" "http://127.0.0.1:8791$route"
    cmp -s "$tmp/body" "$site/$file" || { echo "IPFS mismatch at $route" >&2; exit 1; }
    if [[ $file = *.wasm ]]; then check_wasm IPFS "$route"; fi
    fetch --proxy "socks5h://localhost$socket" "http://$host$route"
    cmp -s "$tmp/body" "$site/$file" || { echo "Onion mismatch at $route" >&2; exit 1; }
    grep -Eqi '^content-security-policy:[[:space:]]*[^[:space:]]' "$tmp/headers" ||
        { echo "Missing onion content security policy at $route" >&2; exit 1; }
    if [[ $file = *.wasm ]]; then check_wasm Onion "$route"; fi
    echo "Both mirrors match $route"
}

check_wasm() {
    grep -Eqi '^content-type:[[:space:]]*application/wasm([;[:space:]]|$)' "$tmp/headers" ||
        { echo "Unexpected $1 WASM content type at $2." >&2; exit 1; }
}

check / index.html
check /app index.html
check /verify index.html
check /relayer index.html
check /maker index.html
check /stats index.html
wasm=("$site"/prover/*/pkg/seal_wasm_bg.wasm)
[[ ${#wasm[@]} = 1 && -f ${wasm[0]} ]] || { echo "Expected one browser prover." >&2; exit 1; }
prover=${wasm[0]%/pkg/seal_wasm_bg.wasm}
prover=${prover#"$site"/}
[[ $prover =~ ^prover/[a-f0-9]+$ ]] || exit 1
required=(.well-known/seal-build-inputs.json mirror.json "$prover"/{pkg,pkg-threads}/seal_wasm_bg.wasm)
for file in "${required[@]}"; do
    [[ -f "$site/$file" && ! -L "$site/$file" ]] || { echo "Incomplete reference site." >&2; exit 1; }
done

if $full; then
    # Only fetch literal paths from the local, CID-checked release. A remote
    # index or gateway response cannot select a URL, query or request header.
    find "$site" -mindepth 1 ! -type d -print0 > "$tmp/files"
    while IFS= read -r -d '' path; do
        file=${path#"$site"/}
        [[ -f $path && ! -L $path && $file =~ ^[A-Za-z0-9._/-]+$ ]] ||
            { echo "Unexpected path in reference site." >&2; exit 1; }
        check "/$file" "$file"
    done < "$tmp/files"
else
    for file in "${required[@]}"; do check "/$file" "$file"; done
fi
echo "The local pin, IPFS gateway and Tor v3 checks passed."
