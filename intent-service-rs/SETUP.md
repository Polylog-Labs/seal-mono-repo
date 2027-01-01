# Set up the Rust intent service on a DigitalOcean VPS

This guide assumes an existing VPS with working nginx routes and TLS.
The Rust service listens on `127.0.0.1:8789`. Preserve nginx, certificates and
renewal settings.

## DigitalOcean quick start for an existing relayer

1. Confirm the approved commit, network, pool and permission to publish.
   IPFS peers can see the Droplet IP. Preserve the private environment,
   executor, journal, database, Tor identity and IPFS repository. Stop the
   old writer before restarting. Never run `make init` or `make reset` on an
   existing instance. For a [fresh relayer](../docs/operations/SIMPLE_RELAYER.md),
   run `make init` once after selecting the deployment.
2. Check the [DigitalOcean Cloud Firewall](https://docs.digitalocean.com/products/networking/firewalls/how-to/configure-rules/)
   and the host firewall. Allow TCP and UDP 4001 for public IPFS peers and
   outbound access for Tor and IPFS. Tor needs no inbound port. Keep 5101,
   8789, 8790 and 8791 on loopback. Preserve SSH, nginx and TLS settings.
3. From the repository root, run **`make run`** as the service user. Keep
   any custom `INTENT_ENV_FILE` and deployment selection. Install missing
   host packages with sudo if needed. Allow time for compilation. With one
   build job and cached dependencies, our two-core, 8 GB test host spent
   about 47 minutes building the Rust binaries. The launcher fetches the
   release or prepares the matching wallet. Running the binary directly
   skips preparation. Set `SEAL_ONION=1` and `SEAL_IPFS=1` in the private
   environment to require both mirrors. Otherwise relaying can start without them.
4. Check health and history in a second shell. Loopback is a trusted proxy
   by default, so these local checks supply the loopback address.

   ```sh
   curl -fsS -H 'X-Real-IP: 127.0.0.1' http://127.0.0.1:8789/relay/health
   curl -fsS -H 'X-Real-IP: 127.0.0.1' 'http://127.0.0.1:8789/history/logs?after=0&limit=1'
   ```

   If `through` stays null or falls behind finality, check that `SEAL_RPC_URL`
   can read logs from the deployment block. Look for `mirror site ready`,
   `ipfs mirror pinned` and `onion mirror ready`.
   Confirm the CID from another IPFS node and open the onion URL in Tor
   Browser. [Verify the files and pool](../docs/operations/MIRRORS.md#run-both-mirrors-on-a-relayer-vps).
   Report only the public CID, onion URL and results. Never share secrets or client data.

## Run Ethereum, Base and Sepolia together

From the repository root, put two different 32-byte hex keys in the Git-ignored
`.env` using a private editor. The executor pays for relay transactions. The solver
fills public intents. Each account can use the same address on Ethereum and Base.

```dotenv
SEAL_MAINNET_EXECUTOR_PRIVATE_KEY=<executor key>
SEAL_MAINNET_SOLVER_PRIVATE_KEY=<solver key>
```

```sh
chmod 600 .env
make check-all
make run-all
```

Check the public addresses printed by `make check-all` before starting. The check
previews new workers without saving them. **Starting a fresh installation with
`make run-all` enables profitable signing on Ethereum and Base.** It uses the
committed deployments, a separate local PostgreSQL database per worker and the
private Flashbots endpoint for Ethereum solver submissions. A new Sepolia worker
has separate keys and starts in simulation mode. The service listens on loopback
ports 8787, 8788 and 8789 respectively. Configure your own HTTPS proxy and public
origin to serve other users. Fund gas separately on each production chain.

For the standard Ethereum and Base deployments, `make run-all` keeps the
configured RPC for chain heads, fees, simulations and public submissions.
If the stock PublicNode endpoint refuses an Ethereum log range or a Base
transaction or receipt lookup, the worker can retry that read on the same
chain. Each backup sees only the public log filter or transaction hash.
The worker checks the backup's chain ID first and keeps the original deadline.
Private solver submissions stay on their configured route.

For Ethereum the allowed backups are `https://rpc.flashbots.net` and
`https://mainnet.gateway.tenderly.co`. For Base they are `https://mainnet.base.org`
and `https://base.gateway.tenderly.co`. Older deployments without `rpcFallbacks`
use these defaults in the order shown. When the deployment specifies
`rpcFallbacks`, the worker uses only the allowed entries in the supplied order.
An empty list disables backups. A custom `SEAL_RPC_URL` uses only that endpoint.
Restarting picks up the change without rewriting an existing worker's settings.

An installed host uses `/var/lib/seal/networks`. A regular user without that directory
gets `$HOME/.local/share/seal/networks`. Set `INTENT_NETWORKS_DIR` to choose another
private directory. A fresh setup needs an empty or absent directory. Run as a
regular user, or as root with a dedicated `seal` account that can write there.

**Already generated different mainnet keys?** Leave the network directory intact.
If a complete pair differs from an unused generated wallet, the launcher prepares a
separate wallet and database under `operators/` in that directory. It keeps the
network settings, signing policy and limits, including any signing pause. The
original files and Sepolia stay in place. After all checks pass, `make run-all`
saves the new environment as `operators/ethereum.env` or `operators/base.env`.
Use those paths for later changes and back up the entire network directory,
including hidden directories, together with the private repository `.env`.

A saved operator wallet requires its original keys on restart. If a previous
worker has a journal or signs of prior use, recover its matching keys and follow
the [handover procedure](#rehearse-an-executor-change) to change identities.
Never delete a wallet, key or journal to clear an error. See
[per-chain keys](#mainnet-signer-keys-in-the-repository-env) for separate accounts.

### Manual deployment selection

For custom deployments or databases, initialize each new worker separately.
Keep an existing Sepolia installation intact.

1. Use a private directory such as `/var/lib/seal/networks` with mode `0700`. Put
   `ethereum.env`, `base.env` and `sepolia.env` in it. Use regular files with mode
   `0600`, owned by the same non-root account. Keep a single writer for each identity.
   To reuse an existing Sepolia service, stop the old writer at cutover and move its
   environment intact, retaining the existing absolute paths, database, journal and keys.
   Back up the private state first. Never reinitialize that identity.
2. For each **new** production identity, work as the service account in a writable checkout.
   Set `SEAL_DEPLOYMENT_RUN` to its verified directory containing `mainnet-config.json`
   and `relayer-pins.json`, and set its `SEAL_RPC_URL`, `SEAL_BIND` and
   `SEAL_RELAYER_ORIGIN`. Use absolute paths accessible to the worker account.
   Run the following once for Ethereum, then repeat with Base's settings and
   `name=base`. The new configuration starts in `simulate` mode.

   ```sh
   dir=/var/lib/seal/networks
   name=ethereum
   service=./intent-service-rs/target/release/seal-intent-service
   "$service" --env "$dir/$name.env" init
   "$service" --env "$dir/$name.env" postgres
   ```

   Each worker needs its own database, journal directory, configuration and loopback port.
   Use a separate database per network even on a shared PostgreSQL server. To supply
   your own, configure `SEAL_DATABASE_URL` before initialization. Keep any transfer
   database separate across networks too. Route each HTTPS origin to its worker, for
   example Ethereum on `127.0.0.1:8787`, Base on `127.0.0.1:8788` and Sepolia on
   `127.0.0.1:8789`. The supervisor does not install proxy routes or prepare site mirrors.
   The single-network `make run` turns on the Tor and IPFS mirror for its relayer. The
   supervisor gives workers only their own environment files, so Sepolia's mirror stops
   unless you add these to `sepolia.env` first:

   ```sh
   SEAL_MIRROR=auto
   SEAL_SITE_RELEASE=/srv/seal/releases/site/release.json
   SEAL_SITE_LOCAL=/srv/seal/site
   ```

   Use absolute paths the worker account can read. `SEAL_SITE_RELEASE` is this checkout's
   release record with `release-signers.json` and `release-manifest.json`, when present,
   beside it. `SEAL_SITE_LOCAL` is a [`make site`](../docs/operations/MIRRORS.md) package,
   used when there is no published release. The supervisor never builds one. Tor and IPFS
   state stays beside the existing journal, so the onion address does not change. Set a
   mirror in one worker only, or give each its own `SEAL_SITE_BIND`.
3. Before enabling `profitable` mode, set the solver key in the repository
   `.env` or set `SEAL_SOLVER_PRIVATE_KEY` in the worker's environment.
   Set `SEAL_SOLVER_PRIVATE_RPC_URL` for
   Ethereum. It is optional on Base. Keep the executor, solver and fee-claim reserve
   accounts distinct and keep all production signers separate from Sepolia. Back up
   the reserve key with the other keys. The workers fill public zkIntents only when
   proceeds cover gas and the configured margin, and disable RFQ quoting and making
   on both mainnets. See [gas funding](../docs/operations/SIMPLE_RELAYER.md#self-funding-on-mainnet).
4. Check the files from the repository root before changing your launcher.

   ```sh
   make check-all INTENT_NETWORKS_DIR=/var/lib/seal/networks
   ```

   This checks the three local configurations and shared resources without opening
   journals, starting database servers, binding HTTP ports or sending transactions.
   It cannot check RPC availability, live deployments, funding or database access.
   It refuses an Ethereum or Base configuration without the pool's `deploymentBlock`,
   which `init` copies from `mainnet-config.json`. Recheck after changing the signing policy.
5. When ready to start, run `make run-all`. To make `make run` start all three too,
   save `INTENT_NETWORKS_DIR := /var/lib/seal/networks` in the ignored
   `intent-service-rs/.runtime.mk`. Check each worker's `/relay/health` and `/relay/info`, chain,
   executor, pool and solver status through its own origin. Remove the directory
   setting to select the single-network launcher again, with the correct environment.

Ethereum and Base run concurrently. Sepolia defers new execution while either
production worker has work, then resumes. Signed transactions and recovery work
can finish. The dispenser and any test gas sponsorship stay on Sepolia. Once the
local checks pass, a worker that exits is rechecked and retried independently.
Stop the supervisor once and let every worker drain before restarting.

The workers share an empty `.priority` lock file in the networks directory. A worker's
first run may add a solver or reserve key to its environment. That is accepted when the
worker restarts, provided no other network uses the key. Every JSON log line names its
network in `chainId`.

### Mainnet signer keys in the repository .env

Use the Git-ignored `.env` at the checkout root. Keep it a regular file owned by
the account running Make, mode `0600`. Use a private editor on the host. Never
commit this file, paste keys into commands or use a deployer key as a signer.

For an existing installation with different signers, use these names. Replace
each placeholder with the matching 32-byte hex key, with or without `0x`.

```dotenv
SEAL_ETHEREUM_EXECUTOR_PRIVATE_KEY=<ethereum executor>
SEAL_ETHEREUM_SOLVER_PRIVATE_KEY=<ethereum solver>
SEAL_BASE_EXECUTOR_PRIVATE_KEY=<base executor>
SEAL_BASE_SOLVER_PRIVATE_KEY=<base solver>
```

For a shared address, replace that role's
two entries with one `SEAL_MAINNET_EXECUTOR_PRIVATE_KEY` or
`SEAL_MAINNET_SOLVER_PRIVATE_KEY`. Sharing a key links the addresses on both
chains and puts both balances at risk if it leaks. Fund gas separately on each
chain. Keep the executor, solver and reserve distinct. The same prefixes work
for `RESERVE_PRIVATE_KEY`, or leave the generated reserves in place.

1. Stop the workers and back up the private files and state. Copy the existing
   mainnet keys under the names above. Run `make check-all` and confirm that
   the public addresses match the accounts you intended to keep.
2. Once the addresses match, you can remove the corresponding unprefixed
   signer entries from the worker files (the `*.private.env` files after
   `simplify-env`). Keep all other settings, journals, databases and Sepolia
   keys in place. Back up the repository `.env` with the network files.
3. Run `make check-all` again, then `make run-all`. Restart the supervisor
   after edits. Automatic worker restarts use the keys loaded at launch.
   Single-worker commands that need these keys require a complete private
   worker environment. Restore the backed-up signer entries before using them.

For a **new** Ethereum or Base worker, add `--executor-address PUBLIC_ADDRESS`
to the `init` command above to bind the new configuration to a key held only in
the repository `.env`. Use the same public address on both chains for a shared
executor. This option cannot replace an existing wallet. Follow the
[handover procedure](#rehearse-an-executor-change) to change a live executor.

### Short network files

To keep wallet keys and database passwords out of the files you edit, stop the three
workers and back up the network directory and wallet state. With `INTENT_NETWORKS_DIR`
already set, run this once from the checkout.

```sh
make simplify-env
```

The command checks all three workers locally, separates their settings and checks the
saved files again. It leaves signing policy, addresses, journals and databases unchanged.
It starts no services. If interrupted, rerun the same command. You can also keep using
the original one-file layout.

An example `ethereum.env` after conversion looks like this.

```dotenv
SEAL_BIND='127.0.0.1:8787'
SEAL_DEPLOYMENT_RUN='/var/lib/seal/networks/runs/ethereum'
SEAL_PRIVATE_FILE='ethereum.private.env'
SEAL_RELAYER_ORIGIN='https://intent-ethereum.example.com'
SEAL_RPC_URL='https://ethereum-rpc.example.com'
SEAL_SOLVER_PRIVATE_RPC_URL='https://private-rpc.example.com'
```

Edit the network settings in `ethereum.env`, `base.env` or `sepolia.env`. Leave
`SEAL_PRIVATE_FILE` pointing to the matching file beside it. The service keeps keys,
database credentials, state paths and other options in each `*.private.env`. Use the
short file for `--env` commands. Run `make check-all` after edits. The usual `make run`
command reads both files.

Keep **both files** private (mode `0600`, same owner) and back them up together.
RPC URLs can contain credentials. Splitting the files preserves existing keys.
Replace exposed credentials before funding or restarting a worker.

## Optional Sepolia payment dispenser

On a supported Sepolia deployment, **`make run`** starts the public
[test payment dispenser](../apps/testnet-links/README.md#public-dispenser)
automatically. Use `make run DISPENSER=0` to keep it off or `make run-testnet`
to require a supported deployment. Ethereum and Base never serve these routes.
For a service manager that launches the prepared binary directly, use
`seal-intent-service --env PRIVATE_ENV_FILE run --testnet`. Keep the existing
environment, deployment selection and gas policy. The flag requires Sepolia
(chain 11155111), a deployment block and a supported USDC or USDT position.
It never switches networks. Gas sponsorship remains independent.

Stop the old relayer process before starting the new one. No host reboot,
reinitialization or additional listener is needed. Check for
`"testnetDispenser":true` in the startup log and `/relay/health`. Verify the pool matches
the Sepolia web build.

```sh
curl -fsS -H 'X-Real-IP: 127.0.0.1' http://127.0.0.1:8789/relay/testnet/status
```

The response includes `chainId`, `pool` and `remaining`. An empty inventory
starts at zero. The same HTTPS proxy must forward this GET and the JSON POST
routes `/relay/testnet/donate`, `/relay/testnet/challenge` and
`/relay/testnet/redeem`. Keep request and response bodies out of logs.

The iPhone Settings picker adds an optional `asset` of `USDC` or `USDT` to
the status query and both challenge and redeem bodies. Check
`/relay/testnet/status?app=true&asset=USDC` and the USDT equivalent.
Update the service before distributing a client that sends the filter.
Without it, existing clients keep the first-available behavior. The service
identifies the asset from the verified donation and tags older unassigned
links on startup. A receipt still recovers its original link across filters.

The dispenser checks finalized history first. For newly mined links it also
checks the most recent 512 blocks of Sepolia pool transfers. It verifies
the funding block and checks that the payment is unspent before storage,
assignment and receipt recovery. A replaced block invalidates the link.
Older links may need to wait for history to catch up after a restart.
This lookup leaves the wallet's finalized history unchanged.

The relayer stores encrypted payment codes and hashed receipts in its existing
PostgreSQL database under `seal_dispenser`. The encryption key derives from
the pool and the existing admission key. Preserve that key across restarts.
If executor lanes have different keys, route these endpoints to one enabled
lane per pool. Starting another dispenser for that inventory with a different
key fails. The service clears expired codes every five minutes and removes
the record after the refund window. Restarting with `make run DISPENSER=0`
disables all four routes and leaves the saved inventory intact.

## Quick setup after host installation

Use the workflow below, or run `make setup` from the checkout with a
private `SEAL_DATABASE_URL` and `SEAL_RELAYER_ORIGIN` supplied. Set
`SEAL_TESTNET_RUN` to a completed, verified deployment of the hash-based pool: its
`testnet-config.json` has a `sealPool` section (pool, deployment block, WETH and positions, as
`deployLocalSealPool` records it) and its `relayer-pins.json` pins the pool's runtime. Follow the
[Sepolia deployment plan](../docs/operations/SEPOLIA_SANDBOX.md).
`INTENT_ENV_FILE` selects the private environment for both `make setup` and
`make run`. The default is `/var/lib/seal/intent-service/.env` when that file
exists, with the checkout's `.env` used otherwise.
`INTENT_SETUP_FLAGS=--execute` explicitly enables Sepolia signing
after RPC verification and both database migrations pass.

Select a Sepolia deployment with a `sealPool` section and matching contract pins:

```sh
SEAL_TESTNET_RUN=/absolute/path/to/hash-based-run make run
```

No setup command, replacement environment or new executor funding is required.
`make run` keeps the existing keys, RPC/database settings, execution policy and
ETH spending caps. It verifies the selected deployment's contract bindings
and runtime pins before signing. Sepolia test-subsidy mode sponsors gas by default.
Fee claims (`feeClaimGas`) cover a transfer's envelope. Deferred
intents retry from the saved journal without resubmission, provided they have
not expired. The service also scans Neon on startup and every 20
minutes, recovering encrypted deferred intents for the current chain, pool and
executor. Recovered requests must pass authorization, simulation and execution
policy checks again; the existing nonce journal and spending totals remain
authoritative. Mainnet policy is unchanged.

The executor lock covers recovery and configuration updates. Before switching
Sepolia pools, finish open batches, RFQ bundles, nonce repairs and payment
consolidations on the old pool. The switch checks the old executor's PostgreSQL
queue even if the old journal is missing. Allow released slots from a certified
batch to finish their watch period. A database read failure stops the switch.
A transaction receipt alone cannot tell the service whether it has saved the
batch outcomes and fees. If recovery is
unfinished, run the previous deployment with its own keys and journal until it
finishes. Resolve RPC and database failures before trying again.

A switch with a readable journal checks signed direct transactions against final
receipts or finalized nonces. It archives the exact encrypted journal, preserves
the executor nonce and daily spending, and retires the old pool's unsigned work.
If Sepolia cannot read the previous pool's journal, it still starts a new one at
the pending nonce, setting aside the old file if present. That path cannot
recover prior spending or requests. Back up the journal and verify the key
before selecting a new pool. Ethereum mainnet requires a separate instance for
a new pool. An interrupted configuration save is safe to retry with `make run`.

`make check-config` performs a read-only local configuration/pin check without
network requests or transactions. Startup errors distinguish configuration,
contract verification and recovery failures without printing secrets. A custom
`INTENT_RUNNER` continues using its configured private environment path.

Setup can complete keys generated with the CLI `keys` command. It preserves an
existing initialized executor, journal and policy, and refuses pool changes.
Stop the existing service before setup or a foreground run. A dedicated database
schema owner is required.
Neon pooled URLs remain unchanged. If schema migration fails, have the database
owner provision the dedicated schemas or supply a dedicated owner credential;
repeating the same restricted URL cannot create missing permissions.

## Scope and required inputs

Use the `seal-intent-service --env PRIVATE_FILE run` workflow. Node/npm and `psql` are not
runtime dependencies. Deployment artifacts must already have been installed and
verified as described in [the testnet runbook](../docs/operations/SEPOLIA_SANDBOX.md).

Obtain these inputs before dependent steps:

| Input      | Requirement                                                                                 |
| ---------- | ------------------------------------------------------------------------------------------- |
| SSH access | Operator account with sudo on a Debian/Ubuntu host using systemd                            |
| Revision   | Approved full Git commit SHA, not an unreviewed moving branch                               |
| Identity   | Fresh initialization or restoration of an existing executor                                 |
| Deployment | Absolute path to the selected run, containing `testnet-config.json` and `relayer-pins.json` |
| Database   | Dedicated PostgreSQL database/owner credentials with verified TLS                           |
| Origins    | Intended HTTPS intent service origin and exact allowed frontend origin                      |
| Activation | Approved signing policy and transaction/daily limits                                        |

The following single-network examples use Sepolia. Ethereum and Base need
their own verified deployment, prices and signing policy. Follow
[the three-network setup](#run-ethereum-base-and-sepolia-together) for a shared host.

An Ethereum or Base configuration may specify its own `treasury` policy. See
[Self-funding on mainnet](../docs/operations/SIMPLE_RELAYER.md#self-funding-on-mainnet).
Its reserve key, `SEAL_RESERVE_PRIVATE_KEY`, is written by `keys` and created by
`make run` when missing; back it up with the other keys. It must differ from the
executor and filler keys. Fee-note claims also need the `seal` CLI built
(`cargo +1.94.1 build --release --locked --manifest-path seal-cli/Cargo.toml`);
its prover is built in, so no proof files are fetched.

Commands below use account `seal`, home `/var/lib/seal`, and checkout
`/opt/seal-pool-mono`. For an existing installation, retain its account and paths
and adjust every command and service setting consistently. Never overwrite an
existing `.env`, initialize a replacement wallet accidentally, or copy an executor
to a second active host. Do not print secret files or use shell tracing.

The recommended HTTPS origin is `https://intent.sealpool.app`. Configure DNS, TLS
and proxy routing before changing an existing endpoint. Use the systemd unit and private state paths consistently. Never start two
executors with the same keys.

## 1. Inspect and prepare the host

Run as the SSH operator:

```sh
cat /etc/os-release
free -h
df -h /opt /var/lib
sudo ss -ltnp 'sport = :8789'
sudo systemctl list-units --all 'seal*'
sudo nginx -t
```

Identify any existing process before proceeding; do not kill an unknown listener.
Check capacity for a release build and growing journal/storage. There is no measured
minimum Droplet size in this repository; reduce build concurrency if necessary,
and stop on out-of-memory or disk exhaustion instead of claiming a verified size.

For a fresh installation only:

```sh
sudo apt-get update
sudo apt-get install -y build-essential pkg-config libssl-dev ca-certificates curl git python3
sudo useradd --system --create-home --home-dir /var/lib/seal --shell /usr/sbin/nologin seal
sudo install -d -o seal -g seal -m 0750 /opt/seal-pool-mono
sudo install -d -o seal -g seal -m 0700 /var/lib/seal/.config/seal/locks
```

If `seal` or the checkout already exists, inspect ownership and reuse it rather
than rerunning creation commands. Leave firewall/SSH and nginx rules intact;
backend port 8789 must not be exposed publicly.

### HTTP/2 on the relayer's nginx site (one time)

This is the one approved change to an existing nginx site. Over HTTP/1.1 a browser
opens at most six connections to the relayer, and the archive feed and RFQ
long-polls hold some of them, so status polls and quotes queue behind them.
HTTP/2 carries every request of a tab over one connection.

Check the version with `nginx -v`. On nginx older than 1.25.1 (the live host runs
1.24.0), add `http2` to the TLS `listen` lines of the relayer's `server` block,
and change nothing else:

```nginx
listen 443 ssl http2;
listen [::]:443 ssl http2;
```

On nginx 1.25.1 or newer, keep the `listen` lines and add `http2 on;` inside the
same `server` block instead. On older nginx the flag applies to every site on that
address and port, which is safe for HTTPS sites. Keep every other rule as it is:
no CORS headers in nginx, no request-body logging, the backend on loopback. Then:

```sh
sudo nginx -t && sudo systemctl reload nginx
curl -sI --http2 https://intent.sealpool.app/healthz | head -1   # HTTP/2 200
```

A reload keeps open connections; nothing in the service changes.

## 2. Check out and build the approved revision

For a fresh, empty checkout directory:

```sh
sudo -u seal -H git clone https://github.com/Polylog-Labs/seal-mono-repo.git /opt/seal-pool-mono
sudo -u seal -H git -C /opt/seal-pool-mono checkout --detach APPROVED_COMMIT_SHA
sudo -u seal -H git -C /opt/seal-pool-mono rev-parse HEAD
```

Replace `APPROVED_COMMIT_SHA` with the actual approved SHA. For a private repository,
use authorized read credentials without embedding them in URLs or logs. For an
existing checkout, inspect local changes before fetching or changing revisions.

Install rustup as `seal` if absent, following the
[official Rust installation procedure](https://doc.rust-lang.org/book/ch01-01-installation.html).
Download and inspect its installer before execution:

```sh
sudo -u seal -H curl --proto '=https' --tlsv1.2 -fsS https://sh.rustup.rs -o /var/lib/seal/rustup-init.sh
sudo -u seal -H sed -n '1,240p' /var/lib/seal/rustup-init.sh
sudo -u seal -H sh /var/lib/seal/rustup-init.sh -y --profile minimal --default-toolchain none
sudo -u seal -H /var/lib/seal/.cargo/bin/rustup toolchain install 1.94.1 --profile minimal
sudo -u seal -H /var/lib/seal/.cargo/bin/rustup run 1.94.1 cargo build --release --locked --manifest-path /opt/seal-pool-mono/intent-service-rs/Cargo.toml -j 2
```

Rust 1.94.1 is the package's declared minimum. If the approved revision changes this requirement, use its reviewed
version. The root Makefile pins the same Rust release. Record compiler version and commit in the handoff.

## 3. Initialize once, or restore

### Fresh identity

Securely install the verified selected-run artifacts at their final path, readable
by `seal`. Verify their chain, pool, adapters and code hashes against the approved
deployment. The selected run must include all four proof routes, its adapters
and all runtime pins.

Open a shell as the service account:

```sh
sudo -u seal -H /bin/bash
cd /opt/seal-pool-mono
umask 077
export SEAL_TESTNET_RUN=/opt/seal/releases/sepolia
export SEAL_RELAYER_ORIGIN=https://YOUR_RELAYER_DOMAIN
read -r -s -p 'Database URL: ' SEAL_DATABASE_URL
printf '\n'
export SEAL_DATABASE_URL
./intent-service-rs/target/release/seal-intent-service init
unset SEAL_DATABASE_URL
exit
```

Replace the artifact path and origin before execution. The database URL must
include a username/password and `sslmode=require` or `sslmode=verify-full`;
optional `channel_binding=require` is accepted. Other query options are rejected
by the current client. TLS peer certificates are verified using system trust.
Use a credential authorized to create the dedicated schemas/tables; do not use a
shared database superuser. PostgreSQL must support the migration's
`CREATE OR REPLACE TRIGGER` syntax (PostgreSQL 14+).

Initialization writes a private root `.env` and a new directory under
`.local/testnet-v1/relayer/`. It refuses an existing `.env`, starts in `simulate`,
and copies the selected run's RPC and contract pins. Set private `SEAL_RPC_URL`
before initialization to use a dedicated RPC endpoint. The app uses a separate
public service binding; verify `/relay/info` reports the selected chain and pool
before generating `VITE_SEAL_RELAYER`.

### Rehearse an executor change

A running instance has one executor and one encrypted journal. A routine upgrade
keeps both. For a planned replacement, rehearse with two isolated service instances
on a private fork before scheduling a cutover.

1. Stop accepting new work on the old instance. Let outstanding quotes expire,
   resolve queued batches and payment consolidations, reconcile every signed
   transaction and confirm the executor and batch signer nonces at the chosen
   head. Keep the old identity, fee wallet and journal together for recovery.
   Stop the old writer and disable its restart policy on every host. Use
   the original service account, checkout and private environment to check it.

   ```sh
   SEAL_DEPLOYMENT_RUN="$verified_run" "$service" --env "$old_env" check-handover
   ```

   Save the public block numbers, executor, batch signer and nonces only on
   success. The command checks the local lock and port, opens the existing
   journal and reads this executor's deferred requests, reservations and
   batches in one PostgreSQL snapshot. It checks the deployment and requires
   both signers' head, pending and finalized nonces to agree. A healthy HTTP
   response or a fixed wait can miss work still awaiting finality. If a check
   fails, keep the replacement stopped and resolve the cause on the original
   instance. Preserve signed bytes for recovery.

   The check never signs, funds, migrates tables or changes the journal. It
   can temporarily start the instance's own stopped PostgreSQL. The local
   lock lasts only for the command. Keep other writers fenced, verify the
   database and RPC are the original ones, and check any independent solver
   and maker inventory separately. The check cannot see another host's
   private queues or unsubmitted client quotes.
2. Select the same verified deployment and a **new** private environment path.
   With a disposable copy of the database, run the reviewed binary as the service
   account. The command checks the deployment and applies schema migrations.
   Leave signing disabled.

   ```sh
   umask 077
   SEAL_DEPLOYMENT_RUN="$verified_run" "$service" --env "$new_env" setup --from-env "$old_env"
   ```

   The old environment must point to the rehearsal infrastructure. The command
   copies its database URLs, RPC, public origin and bind address. It creates a new
   journal and signing and submission identities. Confirm the new public executor,
   certificate, fee settings, operating limits and nonce independently.
3. Fund only with fork assets for the rehearsal. Start on a separate loopback
   port. Check the chain, pool and submission key on `/relay/info`, reload the
   wallet and refresh any client pins. Get a new quote and verify a new payment
   and payout. Confirm the prior executor nonce stayed unchanged. Record the two
   public addresses, transaction hashes and nonce observations.
4. Rehearse rollback by draining and fencing the new writer before resuming
   the old instance with its **own** environment and journal. Preserve both
   histories. Run `check-handover` with `"$new_env"` before rollback.
   Reconcile pending transactions again before enabling signing.

This is a manual handover. Automatic key derivation, funding and scheduled
rotation remain outside this procedure. Keep relayed signing disabled if the
approved service policy requires those features.

The prover, mirror and database helpers receive selected operating settings from
the service. Only the setup subprocess receives the explicitly selected database
and RPC credentials. Keep any executable wrappers free of private credentials
and avoid loading the service environment from a helper.

### Restore an existing identity

Stop the previous instance and disable automatic startup there before restoring.
Restore its `.env` and complete `.local/testnet-v1/relayer/` directory together,
plus any separately configured persistent storage. Preserve keys and journal.
Do not run `init`. Update absolute configuration/journal paths privately if the
checkout moved. Restore matching database state and verify the original chain,
pool, executor and submission key. Never repoint the old identity at a new pool.

### Verify private configuration

Use a private editor for `.env` and the JSON file named by `SEAL_RELAYER_CONFIG`.
Do not source the environment file in a shell; the binary parses it as dotenv.

Check ownership and mode without printing contents:

```sh
sudo stat -c '%U %G %a %n' /opt/seal-pool-mono/.env
sudo -u seal test -r /opt/seal-pool-mono/.env
sudo -u seal test -w /opt/seal-pool-mono/.local/testnet-v1/relayer
```

The environment must be owned/readable by `seal` with mode `0600`; private state
must use `0700` directories and `0600` files. Verify `SEAL_BIND=127.0.0.1:8789`,
final absolute journal/config paths, RPC, intent service origin and loopback
`trustedProxies`. The service answers every browser origin, so there is no frontend
origin list.
Confirm adapters and action gas settings match the same run. Keep `simulate`
until signing activation is explicitly within the authorized task.

## 4. Prepare encrypted delivery storage

Review [030_memo_store.sql](migrations/030_memo_store.sql), the memo store, then run:

```sh
sudo -u seal -H /opt/seal-pool-mono/intent-service-rs/target/release/seal-intent-service --env /opt/seal-pool-mono/.env delivery-migrate
```

Expected output: `Encrypted transfer schema ready`. This additive migration creates
`seal_delivery`; it does not rotate credentials. It uses `SEAL_TRANSFER_DATABASE_URL` if configured, otherwise
`SEAL_DATABASE_URL`. Neither belongs in frontend variables.

The deferred-intent path applies
[005_deferred.sql](migrations/005_deferred.sql) lazily when needed. Its runtime
credential must retain permission to execute that idempotent DDL. HTTP startup
alone does not prove deferred storage permissions. Review them with the database
operator without submitting a transaction just to trigger its initialization.

## 5. Install the systemd service

Before installing, confirm `seal-relayer.service` does not name an unrelated or
older deployment. Back up an existing unit outside systemd's unit directories.
Create `/etc/systemd/system/seal-relayer.service` with:

```ini
[Unit]
Description=SEAL ZK Intent Service
Wants=network-online.target
After=network-online.target
StartLimitIntervalSec=300
StartLimitBurst=5

[Service]
Type=simple
User=seal
Group=seal
WorkingDirectory=/opt/seal-pool-mono
Environment=HOME=/var/lib/seal
ExecStart=/opt/seal-pool-mono/intent-service-rs/target/release/seal-intent-service --env /opt/seal-pool-mono/.env run
Restart=on-failure
RestartSec=10
KillSignal=SIGTERM
TimeoutStopSec=120
UMask=0077
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=/var/lib/seal /opt/seal-pool-mono/.local/testnet-v1/relayer
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
```

If restored state or fallback storage lives elsewhere, add its actual directory to
`ReadWritePaths` and confirm ownership. `ProtectHome=yes` means files under
`/root`, `/home` or `/run/user` cannot be used by this unit. Do not leave the
checkout or secrets under those paths with this configuration.

The binary loads secrets itself using `--env`; no systemd `EnvironmentFile` is
needed. Its executor lock is under `$HOME/.config/seal/locks`. Use the same account
and home for manual checks. The lock is local to this host/account and cannot
prevent a duplicate signer on another host or account.

Validate and start:

```sh
sudo systemd-analyze verify /etc/systemd/system/seal-relayer.service
sudo systemctl daemon-reload
sudo systemctl enable --now seal-relayer.service
sudo systemctl is-active seal-relayer.service
sudo journalctl -u seal-relayer.service -n 50 --no-pager
sudo ss -ltnp 'sport = :8789'
```

Expected: active service, `intent service ready` event, and loopback listener. If startup
fails, diagnose contract/key/path/TLS errors; do not weaken verification or delete
state. Repeated failures can hit the start limit; after fixing the cause, use
`systemctl reset-failed seal-relayer.service` and start again. Consult the official
[systemd execution settings](https://github.com/systemd/systemd/blob/main/man/systemd.exec.xml)
and [service settings](https://github.com/systemd/systemd/blob/main/man/systemd.service.xml)
for working-directory, writable-path, and restart semantics.

## 6. Verify loopback and existing HTTPS proxy

Run these read-only checks as the operator, replacing both example origins:

```sh
RELAYER_ORIGIN=https://YOUR_RELAYER_DOMAIN
APP_ORIGIN=https://YOUR_APP_DOMAIN
curl --fail --max-time 10 -H 'X-Real-IP: 127.0.0.1' http://127.0.0.1:8789/healthz
curl --fail --max-time 10 -H 'X-Real-IP: 127.0.0.1' http://127.0.0.1:8789/relay/info
curl --fail --max-time 10 "$RELAYER_ORIGIN/healthz"
curl --fail --max-time 10 -i -H "Origin: $APP_ORIGIN" "$RELAYER_ORIGIN/relay/info"
curl --fail --max-time 10 -i -H "Origin: $APP_ORIGIN" "$RELAYER_ORIGIN/archive/health"
curl --fail --max-time 10 -i -H "Origin: $APP_ORIGIN" "$RELAYER_ORIGIN/archive/backup/info"
curl --fail --max-time 10 -i -H "Origin: $APP_ORIGIN" "$RELAYER_ORIGIN/memos/feed?after=0&limit=1"
curl --fail --max-time 10 -i -H "Origin: $APP_ORIGIN" "$RELAYER_ORIGIN/history/logs?after=0&limit=1"
curl --fail --max-time 10 -i -X OPTIONS -H "Origin: $APP_ORIGIN" -H 'Access-Control-Request-Method: POST' -H 'Access-Control-Request-Headers: content-type,x-seal-work' "$RELAYER_ORIGIN/relay/submit"
```

Accept only when:

- `/relay/info` reports `stack: "hash-based"` and the expected chain, pool, submission
  key, operations (`withdraw`, `transfer`, `consolidate`) and positions. Its `relayer`
  address must match the `executor` in the startup log.
- `/archive/health` returns HTTP 200 with `readable: true` and `writable: true`.
- `/archive/backup/info` returns HTTP 200 with the backup format and bucket size.
- The service's log shows `public routes reach this relayer` shortly after start;
  `public proxy check failed` names each route the proxy misses and the fix.
- Memo feed reads return `entries`, `next`, `hasMore` and `head`; empty entries are valid.
  `/history/logs` returns HTTP 200 with `fromBlock` the pool's deployment block; its `logs`
  stay empty until that block is finalized.
- Responses carry `Access-Control-Allow-Origin: *` and no
  `Access-Control-Allow-Credentials`, and preflight permits POST and the requested
  headers.
- Backend listening remains restricted to loopback.

Health is HTTP liveness, not proof of funding or executable transactions. Loopback
success with public nginx HTML 404 indicates a proxy mismatch; report it and
preserve existing config. A Rust JSON 503 on archive health indicates storage
trouble. Do not add CORS headers in nginx (the service sets them), enable
request-body logging, or expose the backend to bypass a failed check.

## 7. Activate signing and verify persistence

For the reviewed mock Sepolia run, fund the executor address reported by this
instance with test ETH. Initialization starts in `simulate`; when authorized,
privately set configuration `mode` to `test-subsidy`, review its limits, and restart
via systemd. Initial bounds are 0.1 test ETH per transaction and 0.2 per UTC day.
Test-token reference prices do not establish real profitability. Check current
prices, RPC availability, contract verification and balance before declaring
execution ready. Funding an empty wallet itself does not require a restart.

```sh
sudo systemctl restart seal-relayer.service
sudo systemctl is-active seal-relayer.service
```

Repeat acceptance checks and confirm identity is unchanged. Check `systemctl
is-enabled seal-relayer.service`. Reboot only when host maintenance is authorized;
after reboot, verify active status, identity and HTTPS/storage checks again.
Any transaction-based acceptance test needs its own authorized test scenario and
funding; the checks above do not submit transactions.

## 8. Backup, upgrades, and recovery

Before upgrades, gracefully stop the service and make an encrypted, access-controlled
off-host backup of `.env`, complete local state/configuration, and any separately
configured delivery fallback files. Back up database state through the database
provider/operator as well. Keep backups outside the repository and record their
location without exposing credentials. Keys and journal must be restored together.
Back up the maker wallet and signing key as well. Keep the 24 words
separately. They cannot restore incoming RFQ payments on their own.
[Rehearse restoration](../seal-cli/README.md#recover-a-maker-payment)
on the original pool before discarding any private files.
Never remove the journal to clear pending transactions: recovery replays exact
signed bytes. Confirmed status records expire, while earned fee notes remain local.

Record the old SHA and binary, build the approved revision while the service is
stopped, then restart and repeat acceptance checks. A restart deletes no waiting memo:
the memo store deletes provisional memos only once the pool history has read up to the
finalized block again. Avoid replacing a binary while
it is running. Preserve private state and never rerun initialization during an
upgrade. Before rollback, review database and journal format compatibility; reverting
Git alone does not reverse schema changes. If SIGTERM exceeds the stop timeout,
investigate pending work and recovery before starting a replacement process.

### Reset a relayer

`make reset` drops every account and note datum the service stores and replaces the keys
that data was sealed under. The executor, its nonce and daily spending, the settings, the
database and the deployment selection stay. If an existing X-Wing environment is missing
`SEAL_SUBMISSION_SEED`, restore it from backup to keep using the existing data.

On Sepolia, `make run` does this by itself when it finds an earlier release's keys: see
[Upgrading a Sepolia relayer](#upgrading-a-sepolia-relayer).

Fee notes are the hash-based pool's: each is a note of `SEAL_FEE_SPEND_KEY` (8 KoalaBear
elements) at a precommitment the quote named, and the fee ledger (`fee-notes.jsonl` beside the
journal) keeps its opening once the pool records it. `seal-intent-service --env .env export-fees
PRIVATE_OUTPUT` writes them for `seal --raw-keys payment import --role fee`, which claims them
with `seal --raw-keys fees claim`; it stops at the first row it cannot check. Claim any fees secured by `SEAL_FEE_VIEWING_SEED` using the release that earned them before updating.

1. While the service runs, see what would be dropped. Nothing is dropped or replaced, and the
   hosted maker's inventory is shown only while it runs. It creates and holds the executor's
   lock and the `SEAL_BIND` port while it runs, and starts the service's own PostgreSQL to count
   the rows, then stops it, if that is not running:

   ```sh
   make reset
   ```

2. If unclaimed fee notes matter and this version's keys open them, save them with
   `seal-intent-service --env .env export-fees PRIVATE_OUTPUT`. Notes from a version before
   X-Wing encryption are saved with that version, before updating (above). Let every signed
   transaction become final. Stop the service and everything else that uses its databases,
   and run no `set` or `postgres` command until the reset is done. A separate `solver`
   process does not check for an unfinished reset: stop it first, and start it only after
   it. Every executor lane that shares the database loses its data too, also one that is
   stopped.
3. Reset, then start:

   ```sh
   make reset INTENT_RESET_FLAGS=--execute
   make run
   ```

   It asks for the pool address. Without a terminal, add `--pool POOL_ADDRESS`. On Ethereum
   mainnet, add `--mainnet`. Pass the same `INTENT_ENV_FILE` as `make run`. A Sepolia relayer
   that an earlier release left needs none of this (below).

The reset refuses, and that run drops and replaces nothing, while:

- the service, its hosted maker or a `seal` command on its wallets runs;
- a signed transaction still needs finality checks
- the journal holds a batch transaction or a payment consolidation still waiting
  to be sent or confirmed. Finish recovery on the same deployment first
- any executor in a database has an open batch or a slot queued, aggregating,
  settling or still being watched after certification. Resume its original
  deployment to finish that work
- any other session is connected to one of its databases, idle or not (it names the role and
  process), or another executor's live requests are in it. A provider that keeps its own
  sessions in the database makes it impossible to reset;
- a database URL names a transaction pooler (a host containing `-pooler.`), which would hide
  other sessions, or two URLs name one database under different roles;
- the database role does not own the schemas or may not create them;
- a view, column, foreign key or other object outside the service's schemas depends on them
  (a publication of a whole schema is not seen: `FOR TABLES IN SCHEMA` loses that schema);
- a dropped schema or an object in it carries a grant to another role, except in
  `seal_relayer`, which nothing creates again, and to the roles of the earlier split service
  (`seal_relay_*`), which nothing uses;
- the private environment or the configuration is a link or cannot be replaced, or a file to
  move is a link, belongs to another account or is on another filesystem.

It checks again after the pool address is typed, with the data locked. If it is interrupted,
nothing starts until another reset finishes it, into the same backup directory: on Sepolia the
next `make run` does, elsewhere `make reset INTENT_RESET_FLAGS=--execute`.

| Data                                                                                                                                                                                                                                      | What happens                                                                                                                                                                |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Transfer envelopes, deferred intents, intent book, lane reservations, RFQ listings, deposit addresses (`seal_delivery`, `seal_deferred`, `seal_book`, `seal_lanes`, `seal_rfq`, `seal_deposit_addresses`) | Dropped for good. The next `make run` creates them again. Their storage limits are kept.                                                                                    |
| Queue, submissions and fee notes of the split service that earlier versions had (`seal_relayer`)                                                                                                                                          | Dropped for good, with its grants. Nothing creates it again: `make run` never uses it, and a database that still has it keeps it until a reset.                             |
| Journal requests and fee notes, `fee-notes.jsonl`                                                                                                                                                                                         | Cleared from the service. The whole journal file (`journal.bin`) and the ledger are copied to the backup directory first, still encrypted.                                  |
| Earlier pools' journals, the `fee-account` wallet, the hosted maker's keys, words, wallet and state                                                                                                                                       | Moved to the backup directory.                                                                                                                                              |
| `SEAL_SUBMISSION_SEED`, `SEAL_FEE_SPEND_KEY`                                                                                                                                                                                              | Replaced, with the submission public key in the saved configuration. The previous environment and configuration are copied to the backup directory first.                   |
| `SEAL_FEE_VIEWING_SEED`, `SEAL_SUBMISSION_PRIVATE_KEY`, `SEAL_FEE_VIEWING_PRIVATE_KEY`, `SEAL_MAKER_X25519_KEY`, the X25519 keys of versions before X-Wing encryption                                                                     | Removed from the private environment: nothing in this version reads them. Only the backup's copy of the environment keeps them. Every other entry of the environment stays. |
| Encrypted account backups (`seal_backup`), rescue budgets (`seal_rescue`), proof profiles, other schemas and databases                                                                                                                                                               | Kept.                                                                                                                                                                       |
| A maker of your own (`SEAL_MAKER_CONFIG`)                                                                                                                                                                                                 | Kept: its keys and wallet are not the service's.                                                                                                                            |

The backup directory, `reset-backup-*` beside the journal, is readable only by the service's
account and is named in the output. It holds the previous private environment: keep it as
private as `.env`. The copied journal and fee ledger hold every request, and every unclaimed fee
note, up to the reset; the previous keys beside them open both, so unclaimed fees can be
recovered by hand, with the version that sealed them. Delete the directory once nothing there is needed: `rm -r` on it removes
all of these copies. Fee notes already imported
into the previous fee account, and the hosted maker's inventory, stay recoverable from it by
hand with `seal`, the previous keys and the backed-up wallets. The hosted maker starts again
with new keys; send the executor test USDC and test USDT for it. Temporary files that an
interrupted write of these files left beside them are deleted, since they hold the same secrets.

The fee spending key is replaced with the ledger it opens: the old key's notes stay claimable
from the backup with the old key, and the new ledger holds only the new key's notes. Apps read
the new submission key from `/relay/info` and need no build. Account backups exist again once
apps upload them; older copies remain only on peers that hold them.

#### Upgrading a Sepolia relayer

On Sepolia, stop the service, run `git pull`, and run `make run`. Nothing else is needed: no flag,
no prompt and no terminal. When the private environment holds keys this version cannot read,
`make run` resets the relayer once and starts it in the same command. It does so only when every
key has the exact form of one earlier release:

- a version before X-Wing encryption: `SEAL_SUBMISSION_PRIVATE_KEY` and
  `SEAL_FEE_VIEWING_PRIVATE_KEY` set, no seeds, and an X25519 `submissionKey` in the saved
  configuration;
- the X-Wing version of the earlier pool: `SEAL_FEE_SPEND_KEY` is one decimal BN254 element
  instead of eight KoalaBear elements, `SEAL_FEE_VIEWING_SEED` and `SEAL_SUBMISSION_SEED` are
  32-byte hex, and the saved configuration publishes that seed's `submissionKey` and still has
  `feePrecommitment`.

It also finishes a reset that was interrupted. Both the saved configuration and the selected
deployment must be on Sepolia (chain 11155111). Anywhere else, or when a key is missing,
damaged or edited by hand, `make run` changes nothing and `run` stops at the key it cannot read.

The reset is the one above, confirmed with the saved configuration's pool address. It
prints the report, then one line naming the kept executor and the backup directory:

```text
This Sepolia relayer's fee key is from the release before the hash-based pool (one BN254 element in SEAL_FEE_SPEND_KEY), which this release cannot read. Resetting its relayer data once, then starting.
...
Upgraded this Sepolia relayer: its account and note data were dropped, its submission and fee keys replaced, and executor 0x… kept with its nonce and daily spending. The previous environment, configuration, journal, fee ledger and maker wallet are in …/reset-backup-…, readable only by this account.
```

It starts and stops the service's own PostgreSQL itself when that is stopped. It refuses, and
`make run` stops with nothing changed, for the reasons listed above: most often an old process
that is still running, or a signed transaction that is not final yet. Fix the reason and run
`make run` again. The relayer then starts on the selected deployment's pool, keeping the
executor. The hosted maker starts with new keys and an empty wallet, and deposits the executor's
test USDC and USDT of the new deployment. Every later `make run` starts without a reset.

`030_memo_store.sql` drops the envelope archive tables and cannot be rolled back: once it
has run, an earlier version cannot use the archive in that database. `make run` applies the
schemas only after its key, RPC and deployment checks pass; `make setup` and
`make delivery-migrate` apply them too. A role that may not change the tables does not start
until the owner applies it, and `/archive/health` reports `writable: false`.

### Intent validity and gas limits

`quoteSeconds` defaults to `180` (at most `600`); a longer saved value is lowered
to 600 at startup. A quote's deadline is the intent's execution deadline, which
clients choose with `timeoutSeconds`. There is no separate price lifetime: the
service signs only while the fee still covers the simulated cost at the current
price, and the proof's deadline bounds how long an intent can wait. Signed quotes
retain their authorized deadlines. See [Pricing and limits](../docs/operations/SIMPLE_RELAYER.md#pricing-and-limits-defaults-and-overrides).
Frontend deployments do not restart the service.

The service caps gas headroom at the operation's `actionGas` budget when the raw
RPC estimate fits that budget. An estimate above the budget remains deferred with
`reason: gas_limit`; its log includes `operation`, `gasEstimate` and `gasBudget`.
Use those values to distinguish an oversized action from a padding-only rejection.
Queued intents remain saved and may execute before their deadline; subsequent
actions can invalidate them by spending the same notes or advancing the same
account nonce. The service simulates again before signing.

On Sepolia, startup applies the minimum gas envelopes listed above, even when
restarting an existing deployment with the same environment. Larger action
limits are retained. Quotes price measured gas, not the envelope. The service
submits using the simulated estimate plus headroom within the ceiling. Mainnet gas and
profitability policy is unchanged.

### Sepolia gas sponsorship

Sepolia `test-subsidy` mode sponsors gas by default with `make run`. No setup,
configuration edit or `SUBSIDIZE` flag is needed. Startup and signing logs include
`subsidizeTestnetGas: true`. `make run SUBSIDIZE=1` remains accepted as an explicit
request. Saved `INTENT_RUNNER` wrappers and their environment paths are preserved.

Sponsorship applies to all enabled actions and saved intents retried after
restart. Execution skips reference-price and fee-coverage checks because
mintable test tokens have no realizable revenue. New quotes still include fees
in the action asset and use reference pricing as usual.

Contract verification, proof validation, simulation, original deadlines,
gas-price caps, wallet funding and transaction/daily spending budgets remain
enforced. Expired intents cannot execute. Already signed transactions retain
their exact bytes, nonce, gas limit and reserved cost. The service checks receipts
and simulates before retrying a broadcast. Do not delete the journal to clear
pending work. Sponsorship is rejected outside Sepolia `test-subsidy` mode.

## Agent completion report

Report deployed SHA/compiler, service account and paths, enabled/active status,
public executor address, chain/pool and adapter checks, HTTPS/CORS/storage results,
signing mode and reviewed budgets, restart/reboot verification performed, backup
location, and unresolved issues. Never include private keys, full database URLs,
private environment contents, or decrypted intent data.

This runbook was researched against the repository runtime and official Rust/systemd
references. It has not been rehearsed on a fresh DigitalOcean VPS; report actual
host verification separately rather than treating these instructions as a completed
deployment. See [SIMPLE_RELAYER.md](../docs/operations/SIMPLE_RELAYER.md) for protocol
behavior and [transfer delivery](../docs/protocol/TRANSFER_DELIVERY.md) for retention
and fallback details.
