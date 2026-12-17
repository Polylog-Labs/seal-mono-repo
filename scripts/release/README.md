# Signed releases

A SEAL release is everything users run: the website, the proof files it loads, the deployments it
connects to, and the `seal`, `seal-intent-service` and `seal-stark` binaries. A **release manifest** names all of
it by hash, and a release counts as published when **k of n** release signers have signed the
manifest. Anyone can then check what they were served against it: a user's browser, a mirror
operator, the [external probe](../ops/probe.ts) or a reviewer with a clean checkout.

This is the first step: building and checking manifests, with signatures as a pluggable step.
Hardware-key signing, the published signer set and the app checking itself against the manifest
come next (see [Plan](#plan)).

## Repository version and source candidates

The root `VERSION` file identifies a source release. From a checkout or source archive, run
`just release-version` to print its version. Change that file in a reviewed PR for each new
candidate or stable release. Every published version keeps its original tag.

### 0.4.0-default

The default prover uses 22 root queries with 24-bit query grinding for the 16-slot
recursive Ethereum verifier. Use the matching CLI, relayer, root key, verifier
data contracts and settlement contract together. The eight-slot native
reference still uses 20 queries. Use the [Sepolia deployment](../../docs/operations/SEPOLIA_SANDBOX.md)
with its matching binaries and configuration. Keep the previous release
available to withdraw notes held in the previous pool.

Run `just check-ethereum-build` from the candidate checkout for the local build
report. Rehearse the same Ethereum state with `just measure-gas --block NUMBER`
and `just test-mixed-batches --block NUMBER`. Use an archive RPC for fork reads.
Regenerating the gas catalog changes measured receipts. Follow the
[launch guide](../../docs/operations/MAINNET_RELEASE.md#recursive-ethereum-candidate)
for the separate freeze comparison and release evidence.

### 0.4.0-rc.0 rehearsal

This candidate combines the verifier and prover changes in [#142](https://github.com/Polylog-Labs/seal-mono-repo/pull/142)
with the direct Aave token payouts in [#255](https://github.com/Polylog-Labs/seal-mono-repo/pull/255).
Use a fresh Sepolia deployment. Pin the full source commit, deploy the matching
verifiers and pool, and regenerate the deployment record. Rebuild the wallet and
relayer against that record with the matching prover and gas measurements. Keep
the previous release available for existing notes and pending transactions.

Record the funded rehearsal and the artifacts from that exact candidate in the
[release checklist](../../docs/operations/MAINNET_RELEASE.md). A new source version
does not activate a deployment or authorize mainnet deposits.

After the PR lands, tag the reviewed commit on `main` with an annotated `v<VERSION>` tag.
Run `just release-version --verify-tag` on that commit, push the tag and designate each candidate
as a GitHub prerelease. Record the checks run, any failures and the outstanding mainnet approvals
in its release notes. See the [Ethereum deployment instructions](../../docs/operations/MAINNET_RELEASE.md).

Package versions identify individual npm, Rust and Lean packages. Manifest versions identify
wire formats. A repository candidate can reuse the exact lockfiles, binaries and proof bundles
from qualification, with their existing package and format versions.

## Compare the reviewed source with a release candidate

Record the baseline commit and the scope of the review. From a trusted clone
containing both commits, pass their full lowercase SHAs in this order.

```sh
candidate=$(git rev-parse HEAD)
just compare-release-sources "$reviewed" "$candidate" > ../source-changes.json
```

The local report identifies both commits and trees, counts their files and
lists every path with changed Git object ID or mode. A move appears as a
removal and addition. Area labels help assign review. Check all entries,
including `other`, against the actual scope and record the disposition of
each affected component. Inspect the actual patch for each path with
`git --no-replace-objects diff "$reviewed" "$candidate" -- path/to/file`.
Keep private review details out of public artifacts.

This compares tracked source trees only. It ignores the working directory,
treats submodule commits and symbolic links as entries, and does not infer
review coverage. Independently verify build inputs, prover and verifier
bytes, deployed configuration and enabled routes. See the
[release decision](../../docs/operations/MAINNET_RELEASE.md).

### Reproduce the recursive verifier dependency

From the candidate checkout, run `(cd crates && cargo fetch --locked)` once
to fill the Cargo cache. Then run `just check-recursion-vendor` offline. The
check follows the native CLI dependency graph to the local `p3-recursion`
and checks the five circuit packages against the full upstream commit.
It replays the [source patch](../../vendor/p3-recursion-3a69ba6.diff) in a
temporary checkout, compares every source and both licenses byte for byte
and checks the standalone manifest separately. One hunk has no context.
Use `git apply --unidiff-zero` when reproducing it manually. A successful
exit from plain `git apply` can leave `compiled_verifier` at the end of the file.

Record the printed patch and lockfile hashes with the reviewed commit.
The [upstream production notice](https://github.com/Plonky3/Plonky3-recursion/blob/3a69ba61f713c8400b14eb3d8f0e52caa13512c7/README.md#production-use)
calls this revision unaudited and discourages production use. After
reproducing the source, review the following areas against the pinned revision.

| Review area | Code to follow |
| --- | --- |
| Salt ownership and lifted hash inputs | Both salted leaf paths in `src/pcs/mmcs.rs` and the Poseidon circuit input checks |
| Statement selection and exports | `src/backend`, `src/prepared` and `src/pcs/mod.rs` through `level_exports` and the K digest in [batch.rs](../../crates/seal-agg/src/batch.rs) |
| Preprocessing and root wiring | `OneToOne::new`, the W and R statement selectors and [RecAir](../../crates/seal-agg/src/recair.rs) |
| Dependency scope | The [standalone manifest](../../vendor/p3-recursion-3a69ba6/Cargo.toml), upstream implementations, feature selection and the separate FRI and Merkle [patches](../../vendor/PATCHES.md) |

### Reproduce the FRI and Merkle patches

Run `just check-prover-vendor` from a clean release checkout. It includes
the recursion check above. For [FRI](https://crates.io/crates/p3-fri/0.9.0-rc.2)
and the [Merkle tree](https://crates.io/crates/p3-merkle-tree/0.9.0-rc.2)
the lockfile resolves each package to a local directory. The comparison
therefore pins the published archive checksums separately. It reads the
archives from Cargo's registry cache or downloads missing archives from
`static.crates.io`. For a fully offline run, fill the Cargo cache as
above and point `SEAL_P3_ARCHIVES` at the directory holding both original
`.crate` files.

The check verifies the upstream revision recorded in each archive,
replays both patches in temporary directories and compares every
file, including the standalone manifests and the licenses from the
[upstream revision](https://github.com/Plonky3/Plonky3/tree/fe5e46d755b8a7d9069778361e21b33e5978b377).
Record both archive and patch hashes with the release commit.

The check also compares Cargo's normal dependencies for the Linux
batch prover and both WebAssembly configurations. Select
`--package seal-stark-cli --bin seal-stark` in the virtual workspace.
Selecting only the binary lets Cargo enable the browser's
`seal-core/compact-prover` feature in the native build. The native package
uses parallel recursion. Both browser profiles use compact proving and
only the threaded browser enables parallel iteration. The three builds
include the lazy LDE support in FRI.

A feature change requires rebuilding the affected binaries, comparing
the two independent Linux builds and repeating qualification on the launch
host. A source comparison alone leaves behavior and performance open.

## The manifest

[`manifest.ts`](manifest.ts) writes one JSON document:

| Field            | What it pins                                                                                                                   |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `commit`         | The source commit, and whether the build had uncommitted sources                                                               |
| `toolchain`      | The pinned Node (`config/node-version`) and Rust (`RELAYER_RUST_VERSION` in the Makefile), and the Node used                   |
| `site`           | SHA-256 of every site file, the digest of `SHA256SUMS` (as `make site` writes it) and the CID                                  |
| `deployments`    | Each deployment catalog or configuration in the site: its SHA-256 and the chain, pool and contract runtime hashes |
| `prover` | The pinned browser prover manifest and SHA-256 of the worker, WASM editions and supporting JavaScript                                                                         |
| `binaries`       | Name, target triple, size and SHA-256 of the wallet CLI, relayer and batch prover                                                           |

Creating a manifest fails when the site contradicts itself: when `SHA256SUMS` or `release.json`
beside a `make site` output does not match its files, or when deployed contracts disagree with the reviewed receipts and relayer pins, or when a browser prover file differs from its release pin.

The file is an envelope: `{ manifest, digest, signatures }`. `digest` is the SHA-256 of the
manifest's canonical JSON (sorted keys, no whitespace). Each signer signs the message
`seal-release-manifest-v2:<digest>`, so signatures never change the manifest and can be collected
in any order.

## Commands

```sh
# From a clean release checkout with reviewed chain-1 deployment records.
just build-release-native
just check-stark-prover
just compare-stark-prover
make site SITE_TARGET=mainnet

# Use the other builder’s independently received build record.
just compare-release-native "$other_native_json"
node --experimental-strip-types scripts/release/manifest.ts create --site .local/site \
  --native .local/release-native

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
  --site .local/site --native .local/release-native \
  --policy signers.json
```

For Ethereum, create and verify the site from a clean checkout of the wallet release
commit. Keep the manifest, signatures and build outputs outside tracked source, for
example in `.local/`. The wallet release can follow the deployment commit once the
reviewed deployment records are checked in. The native build and wallet must share
one release commit.

The site check recomputes the deployment and prover inventories, file count and byte
total. For Ethereum it compares `.well-known/seal-build-inputs.json` with the Git tree,
pinned Node version and hashes of the lockfile, host policy, prover manifest and three
deployment records. It accepts either boolean screening selection. Compare that choice
with the intended frontend configuration. The hosted wallet must ship the committed
catalog byte for byte. A mirror must ship the exact [mirror transformation](../lib/mirror.ts)
that discovers the onion relayer's key. This consistency check still requires an
independent rebuild and comparison of the entire site before signing.

For Ethereum, both creation and verification require `--native DIR`. The build record must
name the same commit as the manifest and list the pinned compiler release, target,
CPU profiles, build timestamp and native package versions. Every listed binary must match in
size and SHA-256. For staging releases assembled with `--binary NAME:TARGET=PATH`,
repeat that flag for every listed artifact during verification.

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
3. **Check.** The probe compares every file listed in the manifest with the live site. Relayers
   check the CID they pin against it (done: with a signer policy configured, a relayer's mirror
   serves only a release its signers signed; see
   [Signed releases](../../docs/operations/MIRRORS.md#signed-releases)); later the app checks its own configuration and proof files
   against the signed manifest it ships with, and a stricter boot CSP limits what a changed copy
   could load.
4. **Reproducible builds**, below.

### Reproducible builds

Two independent builders must reproduce the same release commit, site inventory,
prover and native executables before signing. Record the source SHA, builder identities,
build image digest, package versions and comparison results in the release review.
Two directories on one machine test path independence. A second operator on a
different machine must repeat the procedure.

#### Linux executables

Use Ubuntu 24.04 on x86-64, Node from `config/node-version`, just 1.59.0 and rustup
with the Makefile’s Rust 1.94.1 toolchain. Install GCC 13, GNU binutils, libc development
headers, pkg-config and OpenSSL 3 development headers. Use the same package builds on
both hosts. The JSON record includes the actual compiler and Ubuntu package versions
for GCC, binutils, libc, libgcc, OpenSSL and pkg-config. The linker is GCC 13 driving
GNU ld.bfd. Preserve that build record alongside each release digest.

`just build-release-native` uses each workspace's locked Cargo dependencies, a fresh
target directory, the commit timestamp as `SOURCE_DATE_EPOCH`, UTC, locale C,
umask 022 and no incremental compilation. It remaps checkout, Cargo home and rustup
home paths for Rust and native C sources. A dirty tree, changed commit, missing or empty
executable or local path left in an output stops the build. The outputs are in
`.local/release-native/`, alongside `native.json`.

Cargo includes the locations of path dependencies outside each workspace in crate
metadata. This includes the vendored prover dependencies and the CLI's path to the
client. To keep those inputs identical, the builder extracts a Git archive of the
commit into a private `/tmp/seal-native-<commit>/` directory. Use an executable
`/tmp` with space for the sources and build products. Build the same commit once
at a time per host. A pre-existing directory stops the build. After an interruption,
check ownership and confirm the previous build has stopped before clearing its work.

| Binary | Rust target | CPU profile |
| --- | --- | --- |
| `seal` | `x86_64-unknown-linux-gnu` | x86-64 baseline |
| `seal-intent-service` | `x86_64-unknown-linux-gnu` | x86-64 baseline |
| `seal-stark` | `x86_64-unknown-linux-gnu` | x86-64-v3, including AVX2, BMI1/2 and FMA |

Verify support for the full v3 profile on each proposed batch host before timing it.
`make run` builds the operator’s prover with `target-cpu=native` by default. That
host-specific build can have a different digest and performance. Use the actual
reviewed files for qualification and service, check their installed hashes against
the signed manifest and repeat qualification if any executable changes. A local
operator rebuild needs its own comparison before it can be used.

On a host that has completed the [relayer setup](../../intent-service-rs/SETUP.md),
run the verified `seal-intent-service` executable directly as the service account.
Follow the same `prepare-run`, `postgres`, `run` sequence as
[the launcher](../../intent-service-rs/run.sh). Use the approved deployment directory
and set `SEAL_COMMIT` to the full reviewed commit, `SEAL_CLI` to the absolute path of
the verified `seal` and `SEAL_STARK_BIN` to the verified `seal-stark`. Check the private
environment file and `batch.sealStark` for overrides. The latter takes precedence over
the environment. Confirm the effective `batch.rootKey` or `SEAL_BATCH_ROOT_KEY` against
the pinned 16-slot key. Record the SHA-256 of the files at their final paths. Keep
the prior executable set and associated configuration for a coordinated rollback.

Exchange the two `native.json` files. On each clean checkout, run
`just compare-release-native /path/to/other/native.json`. This rehashes the three
local executables, checks the source timestamp against Git and compares both build
records, including every package version. The command rejects two paths to the same file.
A copy still has identical contents. Authenticate the second builder and obtain their
record independently. These checks cannot establish how or where a binary was built.
Compare the complete manifest digest too. Resolve every difference before signing.

#### Browser prover

The browser builder stages the three vendored Plonky3 libraries under the
Cargo workspace. Cargo includes absolute paths in the identities of external
path dependencies before rustc remaps file names. This previously made both
WASM files depend on the checkout path. The staged manifest changes only the
three patch locations. The pin includes the input manifests, library sources,
patches, release scripts and lockfile. Both editions build with the lockfile
fixed. The builder checks for changes to the original inputs before writing a pin.

Build in separate clean checkouts to compare results. Each checkout owns a
temporary directory at `.local/hash-based/prover-workspace` during compilation.
A second simultaneous build in that checkout stops without modifying the first
build's files. After an interrupted build, confirm the process has stopped
before moving a leftover directory aside.

`just check-stark-prover` verifies the five **shipped** files and their input hashes.
To rebuild them, install the toolchain in `crates/rust-toolchain.toml`
(`nightly-2026-03-04` with `rust-src` and `wasm32-unknown-unknown`), wasm-pack
0.13.1 and wasm-bindgen 0.2.130. The threaded build uses nightly build-std.
Run `just compare-stark-prover` from a clean checkout. It builds both editions under
`.local/hash-based/wasm` and compares each served file’s path, byte count and SHA-256
with the existing pin. Record the compiler host. The current pin was built on
`aarch64-apple-darwin`. Investigate any host-dependent difference before release.
Only use `just build-stark-prover` when deliberately replacing the reviewed pins.

### Verify installed executables

Choose the signer policy independently and compare the printed commit and
release digest with the approved release. Run the following as the service
account with the three effective paths, after resolving any overrides in
the private configuration. Keep the build directory and its `native.json`
separate from the installation.

```sh
node --experimental-strip-types scripts/release/manifest.ts verify \
  --manifest "$signed_manifest" --policy "$trusted_policy" --native "$reviewed_build" \
  --installed "seal=$cli" --installed "seal-intent-service=$service" \
  --installed "seal-stark=$prover"
```

After starting the service on Linux, repeat with `service=/proc/$pid/exe`
using the actual service PID from the supervisor. This checks the running
image even if the file on disk was replaced. Recheck after a restart, upgrade
or rollback. If the process exits, obtain the current PID before retrying.
Record the digest, commit and three SHA-256 values with the release evidence.

The check requires a signed, clean build and compares each executable file
with the signed bytes for its role. It does not inspect private configuration,
establish which helper paths will be used later, or verify CPU compatibility.
Keep the policy, binaries and their parent directories protected from writes
by the service. Add `--site DIR` to check the wallet files in the same run.
