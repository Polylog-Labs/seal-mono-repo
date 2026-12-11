# Signed releases

A SEAL release is everything users run: the website, the proof files it loads, the deployments it
connects to, and the `seal` and `seal-intent-service` binaries. A **release manifest** names all of
it by hash, and a release counts as published when **k of n** release signers have signed the
manifest. Anyone can then check what they were served against it: a user's browser, a mirror
operator, the [external probe](../ops/probe.ts) or a reviewer with a clean checkout.

This is the first step: building and checking manifests, with signatures as a pluggable step.
Hardware-key signing, the published signer set and the app checking itself against the manifest
come next (see [Plan](#plan)).

## Repository version and source candidates

The root `VERSION` file identifies a source release. From a checkout or source archive, run
`just release-version` to print its version. Change that file in a reviewed PR for each new
candidate or stable release. The current candidate, the first public source release, is `0.3.0-rc.0`. Every published version keeps its original tag.

After the PR lands, tag the reviewed commit on `main` with an annotated `v<VERSION>` tag.
Run `just release-version --verify-tag` on that commit, push the tag and designate each candidate
as a GitHub prerelease. Record the checks run, any failures and the outstanding mainnet approvals
in its release notes. See the [Ethereum deployment instructions](../../docs/operations/MAINNET_RELEASE.md).

Package versions identify individual npm, Rust and Lean packages. Manifest versions identify
wire formats. A repository candidate can reuse the exact lockfiles, binaries and proof bundles
from qualification, with their existing package and format versions.

## The manifest

[`manifest.ts`](manifest.ts) writes one JSON document:

| Field            | What it pins                                                                                                                   |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `commit`         | The source commit, and whether the build had uncommitted sources                                                               |
| `toolchain`      | The pinned Node (`config/node-version`) and Rust (`RELAYER_RUST_VERSION` in the Makefile), and the Node used                   |
| `site`           | SHA-256 of every site file, the digest of `SHA256SUMS` (as `make site` writes it) and the CID                                  |
| `deployments`    | Each deployment catalog or configuration in the site: its SHA-256 and the chain, pool and contract runtime hashes |
| `prover` | The pinned browser prover manifest and SHA-256 of the worker, WASM editions and supporting JavaScript                                                                         |
| `binaries`       | Name, target triple, size and SHA-256 of each CLI and relayer binary                                                           |

Creating a manifest fails when the site contradicts itself: when `SHA256SUMS` or `release.json`
beside a `make site` output does not match its files, or when deployed contracts disagree with the reviewed receipts and relayer pins, or when a browser prover file differs from its release pin.

The file is an envelope: `{ manifest, digest, signatures }`. `digest` is the SHA-256 of the
manifest's canonical JSON (sorted keys, no whitespace). Each signer signs the message
`seal-release-manifest-v2:<digest>`, so signatures never change the manifest and can be collected
in any order.

## Commands

```sh
# Build the site and binaries from a clean checkout of the release commit.
make site SITE_TARGET=production
cargo +1.94.1 build --release --locked --manifest-path seal-cli/Cargo.toml
make intent-build

# Write the manifest (default .local/release/release-manifest.json).
node --experimental-strip-types scripts/release/manifest.ts create --site .local/site \
  --binary seal:x86_64-unknown-linux-gnu=seal-cli/target/release/seal \
  --binary seal-intent-service:x86_64-unknown-linux-gnu=intent-service-rs/target/release/seal-intent-service

# The message each signer signs.
node --experimental-strip-types scripts/release/manifest.ts digest --manifest .local/release/release-manifest.json

# Add a signature made elsewhere, such as on a hardware wallet:
#   cast wallet sign --ledger "seal-release-manifest-v2:<digest>"
node --experimental-strip-types scripts/release/manifest.ts attach --manifest .local/release/release-manifest.json \
  --signer alice --scheme eip191 --signature 0x…

# Or sign with a software Ed25519 key (rehearsals only).
node --experimental-strip-types scripts/release/manifest.ts sign --manifest .local/release/release-manifest.json \
  --signer rehearsal --key rehearsal-ed25519.pem

# Check a site, binaries and signatures against the manifest.
node --experimental-strip-types scripts/release/manifest.ts verify --manifest .local/release/release-manifest.json \
  --site .local/site --binary seal:x86_64-unknown-linux-gnu=seal-cli/target/release/seal \
  --policy signers.json
```

`verify` exits 0 only when every file given matches, the CID matches (when Kubo is installed to
recompute it) and, with `--policy`, at least `threshold` of the listed signers signed and no listed
signer's signature is invalid. Signatures from anyone outside the policy are ignored and reported.
Without `--site` or `--policy` it says what it did not check.

A policy file names the signers and the threshold:

```json
{
  "threshold": 3,
  "signers": [
    { "id": "alice", "scheme": "eip191", "key": "0x<alice's address>" },
    {
      "id": "bob",
      "scheme": "ed25519",
      "key": "<32-byte public key, hex, or a PEM>"
    }
  ]
}
```

### Signature schemes

`SCHEMES` in `manifest.ts` maps a scheme name to one function that checks a signature over the
message for a signer's key. Two exist:

- `eip191`: an Ethereum personal-message signature, which Ledger, Trezor and GridPlus devices
  produce (`cast wallet sign --ledger`, or any wallet's "sign message"). The key is the signer's
  address. This lets the guardian Safe's owners sign releases with the hardware they already use.
- `ed25519`: a raw Ed25519 signature; the key is a 32-byte public key in hex or a PEM. For
  software keys and rehearsals.

Another scheme (an OpenSSH `sk-ssh-ed25519` FIDO2 key through `ssh-keygen -Y verify`, or
minisign) is one more function and a test.

## Plan

1. **Signers.** Choose n release signers, at least two outside the team, each with a hardware key,
   and a threshold k (for example 3 of 5). Record the policy in the repository, publish the signer
   addresses on independent channels, and rehearse signing and losing one signer. Before
   collecting signatures, run
   `node --experimental-strip-types scripts/release/manifest.ts check-policy --policy releases/site/release-signers.json`
   to verify that the roster has distinct signing keys and a valid threshold.
2. **Publish.** Each release adds its signed manifest beside
   [`releases/site/release.json`](../../releases/site/release.json) (as
   `releases/site/release-manifest.json`), in the same commit that names the CID.
3. **Check.** The probe compares the live `index.html` with the manifest (`--manifest`); relayers
   check the CID they pin against it (done: with a signer policy configured, a relayer's mirror
   serves only a release its signers signed; see
   [Signed releases](../../docs/operations/MIRRORS.md#signed-releases)); later the app checks its own configuration and proof files
   against the signed manifest it ships with, and a stricter boot CSP limits what a changed copy
   could load.
4. **Reproducible builds**, below.

### Reproducible builds

A signer signs only what they could rebuild. The target is: **two independent Linux builds of the
release commit produce byte-for-byte identical site files and binaries.**

- **Two builders.** Two people, on two machines they control (or one of them a CI runner and one
  not), each build from a clean clone of the tagged commit: `make site SITE_TARGET=production` and
  the release binaries for `x86_64-unknown-linux-gnu`. On both builders install the Rust 1.94.1 `wasm32-unknown-unknown` target and run `just check-release-wasm` to compare both rebuilt browser modules with the shipped bytes.
- **Same toolchain.** Node from `config/node-version`, Rust from the Makefile pin, `just install` from the lockfile,
  `cargo --locked`; the build image named by digest (for example `ubuntu:24.04@sha256:…`) with its
  package versions recorded.
- **Same environment.** A fixed `SOURCE_DATE_EPOCH` (the commit's timestamp), `TZ=UTC`,
  `LC_ALL=C`, the same checkout path, `umask 022`, and for Rust
  `RUSTFLAGS="--remap-path-prefix=$PWD=/build"` and `CARGO_INCREMENTAL=0`.
- **Compare.** Each builder runs `manifest.ts create` and publishes the manifest digest. Equal
  digests mean equal bytes for everything the manifest covers; the builders then sign. Unequal
  digests name the files that differ (`verify --site` against the other builder's manifest), and
  the release waits until the cause is found and removed.
- **Attest.** Each builder's signature means "I built this commit myself and got this manifest".
  The k-of-n threshold then requires agreement between independent builds, not trust in one.

Known work before builds match: the site's proof bundles are copied, not rebuilt, so they already
match; the Vite bundle must be checked for embedded paths or times; the Rust binaries need the
path remapping above and a pinned linker from the build image.
