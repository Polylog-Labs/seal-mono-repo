# Tor and IPFS Mirrors

A relayer VPS can serve the wallet and the relayer API at one Tor v3 onion
address. Its IPFS node (Kubo) pins the same static wallet and offers it to
peers. A second operator can pin the CID independently. Only the static files
are shared over IPFS. Neither mirror needs a public web port or domain.

## What `make run` serves

On an initialized relayer, run `make run` from the approved checkout. See the
[DigitalOcean quick start](../../intent-service-rs/SETUP.md#digitalocean-quick-start-for-an-existing-relayer).
Running the binary directly skips the launcher and its site preparation.

1. **An explicit package or release.** `SEAL_SITE_DIR` selects a packaged
   site. Alternatively, select `SEAL_SITE_CID` or a release signer policy
   with IPFS enabled. These selections are mutually exclusive. Missing
   required files, a failed signature check or an unavailable selected CID
   stop startup.
2. **A published release.** When [the release record](../../releases/site/release.json)
   names a CID, Kubo fetches it and checks the bytes. In automatic mode, an
   existing manual package can stand in for an unreachable release only
   when neither a signer policy nor a signed manifest is present.
   An explicitly required IPFS or Tor mirror with a selected IPFS release
   stops on fetch failure.
3. **A local package.** The launcher uses `SEAL_SITE_LOCAL` or an existing
   `.local/site` from `make site` when neither signing file is present.
   The operator maintains these packages.
4. **First run without a release.** When no site, CID or signing policy is
   configured, the launcher builds the wallet from the current Git commit.
   It checks the selected catalog and relayer pins against the committed
   deployment. Sepolia uses `config/sepolia`. Ethereum needs reviewed files
   in `config/ethereum` and passes the normal mainnet build checks.
   A custom deployment needs its own matching package.

The build runs with a temporary checkout and home, an empty inherited
environment apart from the system path, and locked npm dependencies.
On Linux a root launcher uses `setpriv` to run the wallet build as `nobody`.
The automatic build disables frontend screening. If the pinned Node version is missing, the
launcher verifies a temporary download against [the archive hashes](../../config/node-sha256).
It removes the build workspace after packaging. Restarting at the same commit
checks the network, commit and files in `.local/mirrors/<target>-<commit>` and reuses them.
A root launcher switching users uses `/usr/local/lib/seal-intent-service/mirrors`.
Move a damaged cache entry aside before restarting. A local build has no
release signatures. Use a [signed release](#signed-releases) for production.

Host setup installs Tor and Kubo. The relayer starts and supervises both.
In automatic mode a missing site or helper is reported and relaying can
continue. Set `SEAL_ONION=1` and `SEAL_IPFS=1` to require both, or turn either
off with `0`. To opt out entirely, remove explicit mirror settings and set
`SEAL_MIRROR=0` in the service’s private environment.

The log reports:

```json
{"event":"ipfs mirror pinned","details":{"cid":"bafy…","gateway":"https://bafy….ipfs.dweb.link","keptReleases":["bafy…"]}}
{"event":"mirror site ready","details":{"bind":"127.0.0.1:8790"}}
{"event":"onion mirror ready","details":{"address":"http://….onion","proofOfWork":true}}
```

For a standalone mirror, select a published release or run `make site` first, then `make mirror`. Standalone mode serves no relayer API.

| Setting             | Default                                   | Meaning                                                                        |
| ------------------- | ----------------------------------------- | ------------------------------------------------------------------------------ |
| `SEAL_MIRROR`       | `auto` under `make run` and `make mirror` | `0` turns the mirror off                                                       |
| `SEAL_SITE_CID`     | the `cid` in `releases/site/release.json` | The release to fetch and serve                                                 |
| `SEAL_SITE_RELEASE` | `releases/site/release.json`              | Another release record                                                         |
| `SEAL_SITE_LOCAL`   | `.local/site`                             | The local build served when there is no release, or while it cannot be fetched |
| `SEAL_SITE_DIR`     | unset                                     | Serve this `make site` output instead, and fail on any mirror error            |
| `SEAL_SITE_BIND`    | `127.0.0.1:8790`                          | The loopback port tor forwards to. Never public.                               |
| `SEAL_ONION`        | on when tor is installed                  | `0` turns the onion service off; `1` requires it                               |
| `SEAL_ONION_DIR`    | `tor/` beside the recovery journal        | Tor's state, including the onion key                                           |
| `SEAL_ONION_CIRCUITS` | on                                      | `0` stops tor naming each connection's circuit, so all Tor clients share one budget |
| `SEAL_TOR_BIN`      | `tor` on `PATH`                           | Another tor binary                                                             |
| `SEAL_IPFS`         | on when Kubo is installed                 | `0` turns the IPFS node off; `1` requires it                                   |
| `SEAL_IPFS_DIR`     | `ipfs/` beside the recovery journal       | Kubo's repository, and the fetched releases                                    |
| `SEAL_IPFS_BIN`     | `ipfs` on `PATH`                          | Another Kubo binary                                                            |
| `SEAL_RELEASE_SIGNERS` | `release-signers.json` beside the release record, when it exists | The release signer policy. With one, only a release its signers signed is served |
| `SEAL_RELEASE_MANIFEST` | `release-manifest.json` beside the release record | The signed release manifest the release CID is checked against            |

Host setup installs `tor` from the distribution and Kubo from [dist.ipfs.tech](https://dist.ipfs.tech/#kubo), or from the same files on [Kubo's GitHub releases](https://github.com/ipfs/kubo/releases) when that site cannot be reached, checked against the SHA-512 pinned in `host-setup.sh`, so a download site cannot substitute another archive. Each download gets 10 seconds to connect and 3 minutes in all, so an unreachable site costs seconds. Kubo defaults to `v0.32.1`; to use a newer release from [the version list](https://dist.ipfs.tech/kubo/versions), set `SEAL_KUBO_VERSION` and `SEAL_KUBO_SHA512` (that archive's SHA-512 for the host's platform). Debian starts its own tor client after install; host setup stops it, since the service runs its own. A host where either cannot be installed still runs the relayer.

## Build the site

On a machine with Node 22 and npm, from the repository root:

```sh
make site
```

The default `SITE_TARGET=testnet` installs locked dependencies, builds the committed Sepolia app and packages it in `.local/site`. A separate `SITE_TARGET=mainnet` build requires a reviewed Ethereum deployment. Keep network names and release records distinct.

| Path           | Contents                                                                                                                                                   |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `site/`        | The web build, plus `_redirects` so IPFS gateways serve `/sandbox`, `/verify` and `/app` (named by older links), and `mirror.json`, so the CID is complete |
| `mirror.json`  | The response headers, security policies and rewrites the hosted app uses                                                                                   |
| `SHA256SUMS`   | One SHA-256 per site file                                                                                                                                  |
| `release.json` | The commit, file count, the digest of `SHA256SUMS` and, with Kubo installed, the CID                                                                       |

With Kubo installed and initialized, `make site` prints the build's CID and whether it is the published release's. The site can be built elsewhere and copied to the host; set `SEAL_SITE_LOCAL` or `SEAL_SITE_DIR` to wherever it lands.

Use Kubo’s `--hidden` option for every directory hash. Without it, the CID omits
the build record and security contact under `.well-known` and Vite’s manifest.
Only those three hidden files are allowed. A directory hashed with the earlier
command has a different CID. Rebuild and sign the new CID before changing a pin.
Keep the site directory immutable, owned by the operator and separate from all
secrets, logs, local config and writable Tor or Kubo state.

## Run both mirrors on a relayer VPS

Use a regular service account on a public relayer. The [IPFS provider record](https://docs.ipfs.tech/concepts/privacy-and-encryption/)
can identify the VPS. Putting the two services on one machine gives users a
Tor route to a public operator. It does not hide where that operator runs.
An independent IPFS provider can keep serving the site during a VPS outage.

1. Build on a clean checkout outside the service’s private directory. Verify
   the target, commit and CID through an independent channel. Check the
   [release signatures](#signed-releases) before using a real wallet. Give
   the service a read-only copy of the package. Keep private keys off the
   build host. The static site has no serverless functions. For a frontend
   with opt-in screening, leave `VITE_DEPOSIT_SCREENING` unset and verify
   that `depositScreening` is false in the build record.
2. Pick short, absolute, private state paths outside the checkout. Reuse the
   existing Tor directory on upgrades. Preserve ownership and mode `0700`.
   Back up the [onion key](#back-up-the-onion-key) separately. Never paste it
   into a ticket, commit, public log or build directory.
3. For the **first provider** with a locally verified package, set these
   entries in the relayer's private environment. Replace all example paths.
   Enabling these services publishes the site. Do this only after the
   operator approves the target and accepts the [IPFS ports](#open-the-ipfs-port).

   ```dotenv
   SEAL_SITE_DIR=/srv/seal/releases/approved
   SEAL_SITE_BIND=127.0.0.1:8790
   SEAL_ONION=1
   SEAL_ONION_DIR=/var/lib/seal/tor
   SEAL_IPFS=1
   SEAL_IPFS_DIR=/var/lib/seal/ipfs
   ```

   Run the existing service with `make run`. These explicit settings require
   both mirrors at startup. To keep relaying even when a helper is down,
   use the default automatic mode with `SEAL_SITE_LOCAL` in place of
   `SEAL_SITE_DIR` and unset both helper flags. This local fallback requires
   an unsigned setup without signing files. Never run a second daemon on
   the same state or ports. For site-only staging, pass these settings as
   process environment to `make mirror`. It has no relayer API and responds
   with 503 to relay requests. A staging host must have its own state.
4. For another provider using a **signed release from IPFS**, unset
   `SEAL_SITE_DIR`, set `SEAL_SITE_CID`, `SEAL_RELEASE_SIGNERS` and
   `SEAL_RELEASE_MANIFEST`, and require `SEAL_IPFS=1`. Check that the signed
   release matches the CID. A local package bypasses signature checks, so
   keep local and signed-release settings separate. `make run` keeps the
   public signer policy and signed manifest beside the release record when
   switching service accounts. Use regular files for all three. Check startup
   logs for `mirror release verified` before relying on a signed release.
5. Check the onion hostname against a trusted copy. On first publication
   read it from `$SEAL_ONION_DIR/service/hostname` and authenticate it
   independently before announcing it. Wait for Tor to bootstrap and its
   descriptor to propagate. A hostname alone does not prove reachability.
   Run the read-only check as the service user with Bash, curl and Kubo.
   Supply the absolute path to the independently verified **site files**.

   ```sh
   scripts/mirror/check.sh --all /srv/seal/releases/approved/site "$CID" "$ONION_HOST" /var/lib/seal/tor
   ```

   This checks the recursive pin, recomputes the reference CID, and compares
   the local subdomain gateway and Tor responses for every file in the
   trusted site directory, including the JS workers, deployment metadata
   and both prover builds. It also checks the wallet and verification
   routes, WASM media types and a nonempty onion CSP. For a quicker check
   after a restart, omit `--all` to sample the three routes, build inputs,
   mirror policy and both WASM binaries. The check uses Tor’s owner-only
   SOCKS socket. It never loads the service environment.
   The ordinary site, Kubo API and local gateway stay bound to loopback.
   Check `/relay/checks` and the same-origin `/relay/info` with the actual
   relayer too. Confirm the expected chain and pool in Tor Browser. Review
   proxy, service and database logging for user identifiers and disable
   request logging, including at third-party frontends.
6. On an **independent node**, verify an entire retrieval against the trusted
   checksum file. Take the primary offline only during staging or an approved
   failover test. A fresh node and a separate pin test network availability.

   ```sh
   ipfs pin add "$CID"
   ipfs get "$CID" -o retrieved
   (cd retrieved && sha256sum --check ../SHA256SUMS)
   test "$(ipfs add -r -Q --hidden --only-hash --cid-version=1 retrieved)" = "$CID"
   ```

7. Restart the service and repeat the checks with the same address and CID.
   To roll back, select the previous verified package or the previous CID
   **and its matching signed manifest**. Preserve the Tor and IPFS state
   paths. For relay-only operation, remove the explicit site and helper
   settings and set `SEAL_MIRROR=0`. Replicas can remain on IPFS after
   the original operator stops hosting.

## Publish a release

A release is published by recording it in the repository, so every relayer that updates serves it:

1. Build it from a clean checkout of the release commit with `make site SITE_TARGET=…`, and note the CID it prints (or run `ipfs add -r -Q --hidden --only-hash --cid-version=1 .local/site/site`).
2. Record it in [`releases/site/release.json`](../../releases/site/release.json): `cid`, `commit` and `sha256sums` from `.local/site/release.json`. Record the team relayer's onion address, from its `onion mirror ready` log, as `onion`, and the ENS name as `ens`.
3. Point the ENS name at the CID:

   ```sh
   SEAL_ENS_RPC_URL=https://… just mirror-ens                 # dry run: prints the transaction
   SEAL_ENS_OWNER_KEY=0x… just mirror-ens --broadcast      # sets the contenthash
   ```

   [`scripts/mirror/publish-ens.ts`](../../scripts/mirror/publish-ens.ts) reads the name and CID from the release record (or `--name` and `--cid`), shows the name's owner, resolver and current contenthash, and prints the `setContenthash` call. It sends it only with `--broadcast`, signed by `SEAL_ENS_OWNER_KEY`, after simulating it from that account. The name then opens at `https://<name>.limo` and in ENS-aware browsers. Registering the name, and keeping its owner key, is the team's.

4. Publish the onion address, CID and ENS name on the landing page and in the docs beside each release.

### Back up the onion key

`SEAL_ONION_DIR/service/hs_ed25519_secret_key` **is** the onion address. Back it up with the rest of the service's private files. Losing it changes the address; leaking it lets someone else serve a fake app at that address.

### Open the IPFS port

Kubo's control API (`127.0.0.1:5101`) and gateway (`127.0.0.1:8791`) stay on loopback. Other IPFS nodes fetch the site through its peer-to-peer port, so allow TCP and UDP 4001 through the host firewall. The node uses Kubo's `server` profile, which stops it from probing private networks around the host. The last three releases stay pinned, so links to a recent version keep working after an upgrade.

### IPFS on a small host

A default Kubo node is built for a server of its own: it answers the DHT for others, relays for them, and lets its network layer use half the host's memory. The service writes these settings into the node's repository on every start, so the node fits on a 1 GB host beside the relayer:

| Setting                                           | Value            | Why                                                                                            |
| ------------------------------------------------- | ---------------- | ---------------------------------------------------------------------------------------------- |
| `Routing.Type`                                    | `autoclient`     | A DHT client. It finds content and announces its own, and answers nobody else's queries        |
| `Reprovider.Strategy`                             | `pinned`         | It announces every block of the pinned releases, and nothing else                              |
| `AutoNAT.ServiceMode`                             | `disabled`       | No reachability checks for other peers                                                         |
| `Swarm.RelayService.Enabled`                      | `false`          | No relaying for other peers                                                                    |
| `Swarm.DisableBandwidthMetrics`                   | `true`           | No bandwidth bookkeeping                                                                       |
| `Swarm.ConnMgr` low and high water, grace         | 20, 40, 1 minute | Kubo's `lowpower` connection limits                                                            |
| `Swarm.ResourceMgr.MaxMemory`                     | `128MB`          | What the network layer may use                                                                 |
| `Datastore.StorageMax`, with `daemon --enable-gc` | `2GB`            | Unpinned blocks are removed once the store passes 90% of this                                  |
| `GOMEMLIMIT` for the daemon                       | `256MiB`         | Go collects garbage harder as the node nears it. Set `GOMEMLIMIT` for the service to change it |

The node still announces and serves the site. Measured with a site the size of the app pinned, another node found it as the site's provider through the DHT, and once connected fetched all 117 MB from it in 11 seconds. The node used 100 to 160 MB of memory throughout, serving included. `SEAL_IPFS=0` turns the node off.

## The onion address is the relayer too

Under `make run`, the site listener also serves the relayer's API: `/relay/*`, `/memos/*`, `/history/logs`, `/archive/*` and `/backup/*` on the onion address reach the same service as its HTTPS address, in the same process, with the same body limits (6 MiB for a backup write). The app and its relayer share one origin, so no CORS is involved and nothing leaves Tor.

The packaged app detects this itself. Opened at an `http://….onion` address, every live deployment that discovers its relayer key uses that onion origin as its relayer and discovers its key from `/relay/info`, after checking the chain and pool as usual (`onionRelayerCatalog` in `apps/web/src/config.ts`). `make site` packages the deployment configuration so that every live deployment discovers its key. Opened anywhere else, such as an IPFS gateway, the app keeps the relayer in its configuration. A mirror without a relayer (`make mirror`) answers `/relay/*`, `/archive/*` and `/backup/*` with 503, and the app offers the wallet path.

Tor gives the service no client address. When circuit export is enabled, the relayer applies its client limits to each circuit. They share one budget of 3,000 requests a minute, apart from the per-address limits of HTTPS clients. Each write still needs its own admission work, which is spent on use, and tor's proof-of-work defence makes flooding the onion service costly. The per-client cooldown between submissions does not apply to onion clients, since they would all share it.

## Running tor safely

- The service refuses to run tor as root. Run it as the regular user that already owns the service's files.
- The generated `torrc` sets `MaxMemInQueues 64 MB`: under a flood, tor drops circuits once that much data waits in its queues. Its own default is three quarters of the host's memory: 768 MB on a 1 GB host. tor itself uses 6 to 31 MB.
- The generated `torrc` does not relay traffic. Its only client port is a Unix socket, `socks` in the onion directory, readable by the service's user alone and limited to onion addresses (`OnionTrafficOnly`). The service uses it to load its own onion address for [`/relay/checks`](SIMPLE_RELAYER.md#frontend-and-health). An onion directory whose path is too long for a socket (over 100 bytes) gets no client port, and that check reports it.
- Tor 0.4.8 and later can make clients solve a small puzzle under load (proof-of-work defence), which makes flooding the onion service costly. The service turns it on when the installed tor supports it, and logs `onion proof-of-work unavailable` when it does not. The Tor Project's own packages ([deb.torproject.org](https://support.torproject.org/apt/)) include it.
- The built-in site listener has no access log. The generated Tor configuration writes service notices locally. Inspect other logging layers independently. The relayer still needs protocol data to process requests.

## Check a mirror

Anyone can check that a mirror serves this repository's code:

```sh
git checkout <commit from release.json>
make site
sha256sum .local/site/SHA256SUMS                                # matches release.json's sha256sums
ipfs add -r -Q --hidden --only-hash --cid-version=1 .local/site/site      # matches the published CID
```

A build from uncommitted sources sets `uncommittedSources: true` in `release.json` and cannot be checked this way. A relayer runs the same `--only-hash` check on every release it fetches before serving it.

## Signed releases

A CID identifies the files. A [signed release manifest](../../scripts/release/README.md) records approval by a threshold of trusted signers.

- **With a signer policy** (`SEAL_RELEASE_SIGNERS`, or `releases/site/release-signers.json` once the team commits one, in the format `{threshold, signers: [{id, scheme, key}]}` that `manifest.ts verify --policy` reads), the relayer reads the signed manifest (`SEAL_RELEASE_MANIFEST`, else `releases/site/release-manifest.json`) before fetching anything. It serves the release only when the manifest's digest is its canonical JSON's, the manifest names exactly the CID being served, at least `threshold` listed signers signed it (`eip191` or `ed25519`), and no listed signer's signature is invalid. Signatures from anyone outside the policy are ignored. Anything else is refused and logged as `mirror release rejected` with the reason: a missing or unreadable manifest or policy, another CID, too few signatures, a bad signature or a changed manifest. In automatic mode the relayer continues with the mirror off. An explicit release or required mirror stops startup. Missing IPFS connectivity also leaves a signed mirror offline. Neither failure can select an unsigned local fallback. A configured policy file that does not exist is refused too, rather than read as "no signers".
- **With a manifest alone** the mirror refuses to serve the release. Install the trusted signer policy separately. Either signing file disables fallback to `SEAL_SITE_LOCAL` and `.local/site`.
- **With neither signing file** the CID alone decides. Each start logs `mirror release signature check skipped`. An operator selecting a local `SEAL_SITE_DIR` must verify its contents independently.

Local builds (`.local/site` and `SEAL_SITE_DIR`) are the operator's own and are not checked against a manifest.

A public gateway such as `dweb.link` can change what it serves. To be sure of the code you run, open the CID through your own IPFS node or a browser that verifies content, such as Brave.

## Current limits

- **Account access.** Browser storage is tied to the site address, so an account saved at one address does not appear at another. On a mirror, choose **Restore with recovery words**.
- **Network calls.** On a relayer's onion address the app relays through that same address (see [The onion address is the relayer too](#the-onion-address-is-the-relayer-too)). On IPFS the app calls the relayer in its packaged configuration, which answers any origin. Every copy still calls the RPC in its configuration; over Tor those calls leave through Tor exits, so they do not reveal the user's IP. Public RPCs sometimes block Tor exits.
- **Market data.** Tor, IPFS subdomain and ENS gateway copies read public Aave rates, gas estimates and Lido's latest report through the network RPC. A custom RPC selects the same path on other hosts. The latest Lido report supplies the period shown in the app. Providers that refuse historical logs may leave the staking estimate unavailable.
- **Tor Browser.** Use Tor Browser for the onion address. A generic browser with a SOCKS proxy can fetch the HTML while withholding Web Crypto from the HTTP onion origin. The wallet refuses to open in that case. The Safer and Safest security levels can block WebAssembly, which proving needs. Use the Standard level for this site.
- **IPFS addresses.** Each release has a new CID, so browser storage does not carry over between releases. Restore the account with its recovery words. Open the app through a subdomain gateway (`https://<cid>.ipfs.dweb.link/`); path gateways (`/ipfs/<cid>/`) do not work yet.
