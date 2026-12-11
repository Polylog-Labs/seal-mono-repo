#!/bin/sh
# Prepares a host to build and run the intent service: a C toolchain, OpenSSL headers, rustup and
# PostgreSQL, plus tor and Kubo (IPFS), with which every relayer hosts the app. `make run` calls this
# first. It installs only what is missing, so on a prepared host it prints nothing and changes
# nothing. tor and Kubo are required when the environment sets SEAL_ONION=1 or SEAL_IPFS=1; otherwise
# they are installed best effort, and SEAL_ONION=0, SEAL_IPFS=0 or SEAL_MIRROR=0 skips them.
#
# It never creates or alters a database, and never touches nginx or certificates. The service
# creates its own private PostgreSQL cluster afterwards (see docs/operations/SIMPLE_RELAYER.md).
#
# Building the service takes about 1.5 GB of memory at its peak. On Linux with less than 2 GB of
# memory and no swap, it adds a 2 GB swap file at /swapfile, once, and lists it in /etc/fstab.
#
#   SEAL_SKIP_HOST_SETUP=1   skip this script entirely
#   SEAL_PG_BIN=/path/bin    use these PostgreSQL programs and do not install any
#   SEAL_SWAP=0              never add a swap file
#
# Usage: host-setup.sh [PRIVATE_ENV_FILE]
set -eu

[ "${SEAL_SKIP_HOST_SETUP:-0}" = 1 ] && exit 0
env_file=${1:-}

have() { command -v "$1" >/dev/null 2>&1; }

postgres_installed() {
  [ -n "${SEAL_PG_BIN:-}" ] && return 0
  have initdb && return 0
  for bin in /usr/lib/postgresql/*/bin /usr/pgsql-*/bin \
    /opt/homebrew/opt/postgresql@*/bin /usr/local/opt/postgresql@*/bin; do
    [ -x "$bin/initdb" ] && return 0
  done
  have pg_config && [ -x "$(pg_config --bindir)/initdb" ]
}

# Whether the private environment turns on a mirror feature (`NAME=1`).
env_flag() {
  [ -n "$env_file" ] && [ -r "$env_file" ] && grep -Eq "^$1='?1'?$" "$env_file"
}

# Whether the caller or the private environment turns a mirror feature off (`NAME=0`).
env_off() {
  eval "value=\${$1:-}"
  [ "$value" = 0 ] && return 0
  [ -n "$env_file" ] && [ -r "$env_file" ] && grep -Eq "^$1='?0'?$" "$env_file"
}

# Whether `make run`'s default mirror wants this part: neither it nor the mirror is turned off.
mirror_default() {
  ! env_off SEAL_MIRROR && ! env_off "$1"
}

rustup_installed() {
  have rustup || [ -x "${CARGO_HOME:-$HOME/.cargo}/bin/rustup" ]
}

want_compiler=0 want_pkgconfig=0 want_openssl=0 want_curl=0 want_postgres=0
have cc || have gcc || have clang || want_compiler=1
have pkg-config || want_pkgconfig=1
have curl || want_curl=1
if [ "$(uname -s)" != Darwin ] && ! { have pkg-config && pkg-config --exists openssl; }; then
  want_openssl=1
fi
# Installed even when a database is configured: the service falls back to a PostgreSQL of its own
# when that one refuses its tables. No cluster exists or runs until the service needs one.
postgres_installed || want_postgres=1
want_tor=0
env_flag SEAL_ONION && ! have tor && [ -z "${SEAL_TOR_BIN:-}" ] && want_tor=1

packages=""
add() { packages="$packages $*"; }

if have apt-get; then
  manager=apt
  [ $want_compiler = 1 ] && add build-essential
  [ $want_pkgconfig = 1 ] && add pkg-config
  [ $want_openssl = 1 ] && add libssl-dev
  [ $want_curl = 1 ] && add curl ca-certificates
  [ $want_postgres = 1 ] && add postgresql
  [ $want_tor = 1 ] && add tor
elif have dnf || have yum; then
  manager=$(have dnf && echo dnf || echo yum)
  [ $want_compiler = 1 ] && add gcc make
  [ $want_pkgconfig = 1 ] && add pkgconf-pkg-config
  [ $want_openssl = 1 ] && add openssl-devel
  [ $want_curl = 1 ] && add curl ca-certificates
  [ $want_postgres = 1 ] && add postgresql-server
  [ $want_tor = 1 ] && add tor
elif have apk; then
  manager=apk
  [ $want_compiler = 1 ] && add build-base
  [ $want_pkgconfig = 1 ] && add pkgconf
  [ $want_openssl = 1 ] && add openssl-dev
  [ $want_curl = 1 ] && add curl ca-certificates
  [ $want_postgres = 1 ] && add postgresql
  [ $want_tor = 1 ] && add tor
elif have pacman; then
  manager=pacman
  [ $want_compiler = 1 ] && add base-devel
  [ $want_pkgconfig = 1 ] && add pkgconf
  [ $want_openssl = 1 ] && add openssl
  [ $want_curl = 1 ] && add curl
  [ $want_postgres = 1 ] && add postgresql
  [ $want_tor = 1 ] && add tor
elif have brew; then
  manager=brew
  [ $want_pkgconfig = 1 ] && add pkg-config
  [ $want_postgres = 1 ] && add postgresql@17
  [ $want_tor = 1 ] && add tor
else
  manager=none
fi

if [ -n "$packages" ]; then
  if [ "$manager" = none ]; then
    echo "This host is missing build tools or PostgreSQL and has no supported package manager." >&2
    echo "Install a C compiler, pkg-config, OpenSSL headers, curl and PostgreSQL, then retry." >&2
    exit 1
  fi
  sudo=""
  if [ "$manager" != brew ] && [ "$(id -u)" != 0 ]; then
    if ! have sudo; then
      echo "Run as root, or install sudo, to install:$packages" >&2
      exit 1
    fi
    sudo=sudo
  fi
  echo "Installing missing host packages with $manager:$packages"
  case $manager in
  apt)
    # The service runs its own private cluster. Debian would otherwise create and start a second,
    # unused one on port 5432 as soon as the package is installed. This setting stays on the host:
    # remove the file if you later want the distribution to create its default cluster.
    if [ $want_postgres = 1 ] && [ ! -e /etc/postgresql-common/createcluster.conf ]; then
      $sudo mkdir -p /etc/postgresql-common
      echo "create_main_cluster = false" | $sudo tee /etc/postgresql-common/createcluster.conf >/dev/null
    fi
    $sudo env DEBIAN_FRONTEND=noninteractive apt-get update -qq
    # shellcheck disable=SC2086
    $sudo env DEBIAN_FRONTEND=noninteractive UCF_FORCE_CONFFOLD=1 apt-get install -y -qq \
      --no-install-recommends -o Dpkg::Options::=--force-confold $packages
    # The service runs its own tor for the onion mirror. Debian starts a second, unused client
    # daemon on install; stop it. `systemctl enable --now tor` brings it back if you want it.
    if [ $want_tor = 1 ] && have systemctl; then
      $sudo systemctl disable --now tor >/dev/null 2>&1 || true
    fi
    ;;
  dnf | yum)
    # shellcheck disable=SC2086
    $sudo "$manager" install -y -q $packages
    ;;
  apk)
    # shellcheck disable=SC2086
    $sudo apk add --no-cache $packages
    ;;
  pacman)
    # shellcheck disable=SC2086
    $sudo pacman -S --needed --noconfirm $packages
    ;;
  brew)
    # shellcheck disable=SC2086
    brew install $packages
    ;;
  esac
fi

# rustup, pinned. Rather than run the script at sh.rustup.rs, which installs whatever rustup-init
# the server offers, this downloads one release's rustup-init for this platform from
# static.rust-lang.org and runs it only if its SHA-256 is the one pinned here. The pins are the
# `.sha256` files rustup publishes for the release, compared with the files' own hashes. To use
# another release, set SEAL_RUSTUP_VERSION and SEAL_RUSTUP_SHA256 (the SHA-256 of rustup-init for
# this platform, from https://static.rust-lang.org/rustup/archive/VERSION/TARGET/rustup-init.sha256);
# it is refused without one.
RUSTUP_VERSION=1.29.3
rustup_sha256() {
  case "$1" in
  x86_64-unknown-linux-gnu) echo b1c8cb14e30889e7e2999e6b69e62d9e9b9ffc0f4df8180564d306d9680e6c55 ;;
  aarch64-unknown-linux-gnu) echo 9f608c142e0e38a78957d0661ba1dfaf0b6fb37184cfaa4b9a0aa57af6184282 ;;
  x86_64-unknown-linux-musl) echo 1552169aba2836777136ccff7a381e95c17233b5d8250cd5e10ae3cb971bfcfc ;;
  aarch64-unknown-linux-musl) echo 956deacdc27ab82ae7ac821d5d3e9e95e4795d476d17efe99743bb8531ca1031 ;;
  aarch64-apple-darwin) echo 63752a1919a3a4793173ec70f8f212621a7ce38ba6a246095984482f4de20f9f ;;
  x86_64-apple-darwin) echo bc107f1fb0228de7fa32413c89c1b305cea9cd256e94b01150cd054128145429 ;;
  esac
}
install_rustup() {
  version=${SEAL_RUSTUP_VERSION:-$RUSTUP_VERSION}
  libc=gnu
  # Alpine and other musl systems have a musl loader instead of glibc's.
  for loader in /lib/ld-musl-*; do [ -e "$loader" ] && libc=musl; done
  case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) target=x86_64-unknown-linux-$libc ;;
  Linux-aarch64 | Linux-arm64) target=aarch64-unknown-linux-$libc ;;
  Darwin-arm64) target=aarch64-apple-darwin ;;
  Darwin-x86_64) target=x86_64-apple-darwin ;;
  *)
    echo "No pinned rustup for this platform. Install rustup yourself, then retry." >&2
    return 1
    ;;
  esac
  if [ "$version" = "$RUSTUP_VERSION" ]; then
    expected=${SEAL_RUSTUP_SHA256:-$(rustup_sha256 "$target")}
  else
    expected=${SEAL_RUSTUP_SHA256:-}
  fi
  if [ -z "$expected" ]; then
    echo "rustup $version has no pinned SHA-256. Set SEAL_RUSTUP_SHA256 to the SHA-256 of rustup-init for $target, or install rustup yourself." >&2
    return 1
  fi
  work=$(mktemp -d)
  echo "Installing rustup $version for the current user."
  if ! curl --proto '=https' --tlsv1.2 -sSf --connect-timeout 15 --max-time 300 --retry 2 \
    -o "$work/rustup-init" "https://static.rust-lang.org/rustup/archive/$version/$target/rustup-init"; then
    rm -rf "$work"
    return 1
  fi
  actual=$( (sha256sum "$work/rustup-init" 2>/dev/null || shasum -a 256 "$work/rustup-init") | cut -d' ' -f1)
  if [ "$expected" != "$actual" ]; then
    echo "The rustup-init download does not match its pinned SHA-256. Nothing was installed." >&2
    rm -rf "$work"
    return 1
  fi
  chmod 0755 "$work/rustup-init"
  if ! "$work/rustup-init" -y --profile minimal --default-toolchain none; then
    rm -rf "$work"
    return 1
  fi
  rm -rf "$work"
}
if ! rustup_installed; then
  install_rustup || exit 1
fi

# A release build peaks near 1.5 GB of memory, so a 1 GB host without swap kills it. Adds a 2 GB
# swap file when Linux has less than 2 GB of memory and no swap, unless SEAL_SWAP=0. It stays, and
# is listed in /etc/fstab, so later builds have it too.
ensure_swap() {
  [ "$(uname -s)" = Linux ] && [ -r /proc/meminfo ] || return 0
  env_off SEAL_SWAP && return 0
  memory=$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)
  swap=$(awk '/^SwapTotal:/ {print $2}' /proc/meminfo)
  [ -n "$memory" ] && [ "$memory" -lt 2097152 ] && [ "${swap:-0}" -eq 0 ] || return 0
  file=/swapfile
  megabytes=$((memory / 1024))
  if [ -e "$file" ]; then
    echo "This host has $megabytes MB of memory and no swap, and $file exists but is not in use. Run sudo swapon $file, or set SEAL_SWAP=0 to stop this message." >&2
    return 0
  fi
  free=$(df -Pk / | awk 'NR == 2 && $4 ~ /^[0-9]+$/ {print $4}')
  if [ -z "$free" ] || [ "$free" -lt 5242880 ]; then
    echo "This host has $megabytes MB of memory, no swap and less than 5 GB of free disk for a swap file. The build may run out of memory." >&2
    return 0
  fi
  sudo=""
  if [ "$(id -u)" != 0 ]; then
    if ! have sudo; then
      echo "This host has $megabytes MB of memory and no swap. Run as root, or add swap yourself, so the build has memory enough." >&2
      return 0
    fi
    sudo=sudo
  fi
  echo "This host has $megabytes MB of memory and no swap. Adding a 2 GB swap file at $file, listed in /etc/fstab, so the build is not killed for lack of memory. Set SEAL_SWAP=0 to skip this."
  if { $sudo fallocate -l 2G "$file" 2>/dev/null || $sudo dd if=/dev/zero of="$file" bs=1048576 count=2048 2>/dev/null; } &&
    $sudo chmod 600 "$file" && $sudo mkswap "$file" >/dev/null && $sudo swapon "$file"; then
    grep -qs "^$file " /etc/fstab || echo "$file none swap sw 0 0" | $sudo tee -a /etc/fstab >/dev/null
  else
    $sudo rm -f "$file"
    echo "This host does not allow a swap file (a container may not). The build may run out of memory unless the host gets more memory or swap." >&2
  fi
}
ensure_swap

if [ $want_postgres = 1 ] && ! postgres_installed; then
  echo "PostgreSQL was installed but its programs were not found. Set SEAL_PG_BIN to its bin directory." >&2
  exit 1
fi

if [ $want_tor = 1 ] && ! have tor; then
  echo "tor was installed but not found. Set SEAL_TOR_BIN to its path." >&2
  exit 1
fi

# A best-effort download: 10 seconds to connect and 3 minutes in all, tried twice, so a server
# that cannot be reached costs seconds rather than minutes.
fetch() {
  curl --proto '=https' --tlsv1.2 -sSfL --connect-timeout 10 --max-time 180 --retry 1 --retry-delay 2 \
    -o "$1" "$2"
}

# Kubo is not packaged by most distributions. Install the official build from dist.ipfs.tech or
# else the same files on Kubo's GitHub releases, checked against the SHA-512 pinned here, so a
# download site that serves another archive with a matching checksum file cannot change it. The
# pins are the `.sha512` files Kubo publishes for the release, compared with the archives' own
# hashes. To use another release, set SEAL_KUBO_VERSION and SEAL_KUBO_SHA512 (the archive's
# SHA-512 for this platform, from https://dist.ipfs.tech/kubo/versions); it is refused without one.
KUBO_VERSION=v0.32.1
kubo_sha512() {
  case "$1" in
  linux-amd64) echo 36b2951de759710ad81f63f3ec3a75c72323be4c6599e737d7f27b437dce02ed0a1662d676137e98f2e88f0b96e41c4b46b2e1667d874f90e3a7ee437912fda4 ;;
  linux-arm64) echo 2f7b8589f5a1d715ed853766b0eed206be5bbdc9fed6df9e6b350546336cf9d8395e8f5b167ae05d073ab032ca9bfaa441d022b95b1ebb5bc52413276a22c6c2 ;;
  darwin-arm64) echo fb14edf24a6f42a664af180ed07659d47866ed7a4d023e5be40322526daed8ba792bb337cb51502f2cf51fa9247ca53b0dc07b57b94ca3002fdf3adb90a3b0de ;;
  darwin-amd64) echo 4ee48be2b9ae678eb772cc276845b5972372595ffc87185d75ea30c08366434347277a1093b28383cf4c42b57c6224b7a2f7173108c45d6398105192e145b0ee ;;
  esac
}
install_kubo() {
  version=${SEAL_KUBO_VERSION:-$KUBO_VERSION}
  case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) platform=linux-amd64 ;;
  Linux-aarch64 | Linux-arm64) platform=linux-arm64 ;;
  Darwin-arm64) platform=darwin-arm64 ;;
  Darwin-x86_64) platform=darwin-amd64 ;;
  *)
    echo "No Kubo build for this platform. Install ipfs yourself or set SEAL_IPFS_BIN." >&2
    return 1
    ;;
  esac
  if [ "$version" = "$KUBO_VERSION" ]; then
    expected=${SEAL_KUBO_SHA512:-$(kubo_sha512 "$platform")}
  else
    expected=${SEAL_KUBO_SHA512:-}
  fi
  if [ -z "$expected" ]; then
    echo "Kubo $version has no pinned SHA-512. Set SEAL_KUBO_SHA512 to the SHA-512 of kubo_${version}_${platform}.tar.gz, or install ipfs yourself." >&2
    return 1
  fi
  archive="kubo_${version}_${platform}.tar.gz"
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  echo "Installing Kubo $version for $platform"
  verified=0
  for source in "https://dist.ipfs.tech/kubo/$version" "https://github.com/ipfs/kubo/releases/download/$version"; do
    rm -f "$work/$archive"
    fetch "$work/$archive" "$source/$archive" || continue
    actual=$( (sha512sum "$work/$archive" 2>/dev/null || shasum -a 512 "$work/$archive") | cut -d' ' -f1)
    if [ "$expected" = "$actual" ]; then
      verified=1
      break
    fi
    echo "The Kubo download from $source does not match its pinned SHA-512; trying the next source." >&2
  done
  if [ $verified = 0 ]; then
    echo "No Kubo download matched its pinned SHA-512. Nothing was installed." >&2
    return 1
  fi
  tar -xzf "$work/$archive" -C "$work" || return 1
  sudo=""
  [ "$(id -u)" != 0 ] && sudo=sudo
  $sudo install -m 0755 "$work/kubo/ipfs" /usr/local/bin/ipfs
}
if ! have ipfs && [ -z "${SEAL_IPFS_BIN:-}" ]; then
  if env_flag SEAL_IPFS; then
    install_kubo || exit 1
  elif mirror_default SEAL_IPFS; then
    install_kubo || echo "Kubo could not be installed; this relayer will not pin the app on IPFS. Install ipfs, or set SEAL_IPFS=0 to stop trying." >&2
  fi
fi

# tor, when the relayer hosts the app by default. Best effort: a host that cannot install it still
# runs the relayer, without the onion address.
if [ $want_tor = 0 ] && mirror_default SEAL_ONION && ! have tor && [ -z "${SEAL_TOR_BIN:-}" ]; then
  sudo=""
  if [ "$manager" != brew ] && [ "$(id -u)" != 0 ] && have sudo; then sudo=sudo; fi
  echo "Installing tor, so this relayer serves the app as an onion service"
  installed=1
  case $manager in
  apt)
    { $sudo env DEBIAN_FRONTEND=noninteractive apt-get update -qq &&
      $sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends tor >/dev/null; } || installed=0
    # Debian starts its own tor client on install; the service runs its own.
    if [ $installed = 1 ] && have systemctl; then
      $sudo systemctl disable --now tor >/dev/null 2>&1 || true
    fi
    ;;
  dnf | yum) $sudo "$manager" install -y -q tor || installed=0 ;;
  apk) $sudo apk add --no-cache tor || installed=0 ;;
  pacman) $sudo pacman -S --needed --noconfirm tor || installed=0 ;;
  brew) brew install tor || installed=0 ;;
  *) installed=0 ;;
  esac
  [ $installed = 1 ] || echo "tor could not be installed; this relayer will not serve the onion mirror. Install tor 0.4.8 or later, or set SEAL_ONION=0 to stop trying." >&2
fi
