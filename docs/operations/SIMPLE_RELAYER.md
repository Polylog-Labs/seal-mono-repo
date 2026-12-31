# Run a Relayer

For an initialized Droplet, follow the [DigitalOcean quick start](../../intent-service-rs/SETUP.md#digitalocean-quick-start-for-an-existing-relayer).

For a fresh Sepolia instance, first install and verify the selected deployment as described in [the testnet runbook](SEPOLIA_SANDBOX.md). From the repository root:

```sh
SEAL_TESTNET_RUN=/absolute/path/to/selected-run make init
SEAL_TESTNET_RUN=/absolute/path/to/selected-run make run
```

`make init` creates a new Ethereum executor wallet and saves its private keys,
one `SEAL_DATABASE_URL`, RPC URL and local storage paths in a private `.env`.
Leave the database URL empty and `make run` creates a PostgreSQL of its own, or
set a fresh isolated database explicitly. It refuses to replace
an existing `.env`; restarting never creates a new wallet.

Use a dedicated environment and executor for each pool. The selected run must be a deployment
of the hash-based pool, with a `sealPool` section; initialization loads its positions and starts
in simulation mode. To let a funded Sepolia
executor sign, run `make setup` with the same `SEAL_TESTNET_RUN`, a private
`INTENT_ENV_FILE`, and `INTENT_SETUP_FLAGS=--execute`. Use that environment again with
`make run` and configure the frontend with the public relayer settings for this pool.

The recommended HTTPS origin is `https://intent.sealpool.app`; configure DNS, TLS
and the reverse proxy before pointing clients at it. Initialization does not
require an existing intent service URL. Set
`SEAL_RELAYER_ORIGIN` to the intended HTTPS origin during initialization or in
the private `.env` before publishing the endpoint.

## The hash-based pool

The relayer serves the hash-based pool, `SealPool` (docs/hash-based/SPEC.md). Its wire contract,
every request and answer with checked vectors, is
[scripts/tests/fixtures/relayer-wire/hash-based/types.ts](../../scripts/tests/fixtures/relayer-wire/hash-based/types.ts).

**Operations.** `withdraw`, `transfer`, `consolidate` and `convert`. A client asks `POST /relay/quote`,
proves each action against a committed root with the quoted `relayer` and `expiry` bound,
frames the proofs and memos into a 96 KiB (`withdraw`, `transfer`, `convert`) or 192 KiB
(`consolidate`) frame, seals it to the quote's X-Wing `submissionKey`, and posts it to
`/relay/submit`. The relayer opens it, checks each proof natively (no RPC), checks the context
and the pool's scope against the quote, and for a `transfer` or `consolidate` checks that output
2 is the quote's fee note, `cmOut[2] = noteCommitment(feePosition, fee, pre)`, by its own
computation. It then simulates and sends one transaction per proof. A `consolidate` sends the
paying transact first and the consolidation once that is mined; `GET /relay/status/{id}` reports
the second as `followUp`.

A conversion sends the proved payout to the configured, pinned `convertAdapter` for the same
token in its other position. The proof's action hash binds the adapter, destination and owner
precommitment. The relayer submits the conversion and is paid the quoted fee out of the redeemed
asset before it is deposited in the destination position. Enable quoting with `actionGas.convert`.

**Submitter.** On Ethereum, the executor sends direct spends to Flashbots Protect by default.
Signed transactions over `submitter.bundleAboveBytes` (131,072 bytes by default) go to
`https://relay.flashbots.net` as `eth_sendBundle`. A configured list of builders replaces that
relay. All listed builders receive the signed transaction and its target blocks, so choose
operators you trust with the calldata and timing. The solver has its own submission policy.
Other chains use the chain RPC unless private submission or builders are configured.

A two-proof RFQ can exceed the threshold. For each eligible block the executor can target up
to `bundleBlocks` upcoming blocks (default 3). When a block passes without inclusion it checks
the executor nonce, simulates the same signed settlement and retries through the builder set.
The signed deadline bounds every request. Within two Ethereum slots of expiry the executor
stops retrying and leaves an unused nonce to ordinary nonce repair. The maker checks the
settlement event before treating a trade as filled. A failed bundle stays off the public mempool.

An example override for a reviewed provider follows.

```json
"submitter": { "privateRpcUrl": "https://private.example", "builders": ["https://builder.example"], "bundleAboveBytes": 131072, "bundleBlocks": 3 }
```

**Roots.** A proof names a root that holds its notes. When the newest committed root
(`RootCommitted`) holds them, it names that root and its transaction pays no commit. Otherwise it
names the pool's current root, which the pool would commit inside the same transaction
(`transact` and `consolidate` call `commitRoot` when the root is the current one). The relayer
never signs such a spend, since a note landing first would revert it for good: it sends
`commitRoot` from its executor first and signs the spend once the pool knows the root, a block or
two later. There is no keeper, no timer and no root route. The relayer's root transactions are
these commits and the commits for batch slots over the current root, whose own transactions come
later ([Batch settlement](RELAYER.md#batch-settlement)); `rootCommitBudgetWei` bounds what those no
fee has paid for cost a day. A client whose notes are newer than every committed root asks its quote with
`"newRoot": true`; the quote's one `fee` (and `networkCost.gas`) then also covers `commitRoot`'s
gas, measured with the 15% allowance (1,182,802 for the [current receipt](COSTS.md#measured-receipts), at most 1,500,000), at the quote's own
gas price, markup and conversion. The signed quote includes the root in `networkCost.executionWei`,
`totalWei` and the converted amounts. The relayer applies the markup to the combined cost,
charges the profit floor once and rounds the combined token fee once. A quote using a fixed test
fee without a price feed scales it in proportion to the extra cost. A current-root proof under a
quote without it is refused (`root_fee_unpaid`). A root that is neither committed nor current
(a leaf landed between the proof and the submission) is refused as the pool would refuse it,
`422 {"error": "simulation_failed", "reason": "UnknownRoot"}`, and the client proves again
against the new current root. A consolidation's fee transact and its consolidation name one root:
the relayer's one commit serves both, and it is priced once.

**Memo store.** Every action binds `memoHash = keccak256(memo)` of a 1,502-byte memo kept off
chain. The relayer keeps the memos of the actions it sends once each is mined, and accepts
uploads (`PUT /memos/{memoHash}`, the raw bytes) whose hash a mined event binds, holding them
provisionally for a short while before that, a bounded number per client
([limits](RELAYER.md#memos-history-and-quotes)). Anyone reads them: `GET /memos/{memoHash}` and
`GET /memos/feed?after=N&limit=M` (`entries`, `next`, `hasMore`, `head`). A store can withhold a
memo but never alter one.

A wallet can see a mined payment before the relayer publishes its memo, and a
relayer copies another relayer's memos only once their event is final. The SDK
reads a missing memo again at the next block, then less often (the wait doubles
from 12 seconds to 5 minutes of chain time), until its log is final and six hours
old (`MEMO_WAIT_SECONDS`). A failed request, including an HTTP 503, stays eligible
at any age. Each open wallet retries at most 64 earlier gaps per block hash and
scans new logs as usual. Overlapping refreshes share that budget. If saving fails,
the wallet reports the error and retries the save on the next refresh even when no
new logs arrive. The saved scan position stops at the first gap, and before the
first log that isn't final (the RPC's `finalized` block). Reopening the wallet can
read later logs again. Retries depend only on public events and store replies.

After restoring a store from a prolonged outage, run `PositionWallet.rebuild()`
(in the web app, **Settings → Account and backup → Look for missing payments**)
to rescan older absences and any payments a previous wallet version passed over.
A missing memo can also be recovered from the sender's payment file. Keep the
file private. Rescanning cannot reconstruct a memo the store never received.

**Pool changes.** The relayer reads `SealPool.nextIndex()` once per observed block. It includes
the block number, Unix timestamp and number of leaves in `GET /relay/info` as
`history.tip` with fields `block`, `timestamp` and `leaves`. This field is null before the
first successful read. The same unfinalized count goes to every reader. Wallets can use it
to decide when to sync. Only a sync through the selected RPC confirms the balance.

**History.** The relayer keeps the finalized `SealPool` logs from the deployment block, up to
250,000, and serves them at `GET /history/logs?after=N&limit=M`, with the block and hash they
reach, so a wallet restoring from its 24 words reads the tree from the relayer and only the newest
blocks from its RPC. The wallet checks what it gets. Past the cap the pages stop where they are
complete and the relayer reads on for memo hashes alone
([details](RELAYER.md#memos-history-and-quotes)).

**Fee ledger.** Each fee note the pool records is kept with its opening in `fee-notes.jsonl`
beside the journal (`SEAL_FEE_SPEND_KEY` is the key, 8 KoalaBear elements; each quote names a
fresh precommitment). `seal-intent-service --env .env export-fees PRIVATE_OUTPUT` writes them for
`seal --raw-keys payment import --role fee`; `seal --raw-keys fees claim` withdraws them.

The order hub and solver use the deployment’s intent adapter and route solver. The relayer also supports sponsored deposits, deposit addresses and private quotes on the hash-based pool.

**Sepolia.** A run must carry a `sealPool` section (pool, deployment block, WETH, positions) and a
runtime pin for the pool. Select a deployment with these fields using `SEAL_TESTNET_RUN`.

**Local fork.** `just dev-fork --maker off` deploys the pool on an Anvil mainnet fork and starts the
relayer against it; `/local-config.json` and `/relay/info` name the same pool and submission key.
`just test-relayer-fork` runs relayed transfers, a withdrawal and a consolidation there with real
proofs, and `just measure-gas` writes their gas to `config/measured-gas.json`.
Use `just test-relayer-fork --direct-expiry` to check the cutoff separately. The fork advances
to twelve seconds before the signed deadline while the host clock still allows at least 24
seconds. The test calls the pool with the actual transfer proof and requires the relayer to
return HTTP 422 without recording the intent or using an executor nonce.

### Fee history

The [relayer dashboard](https://app.sealpool.app/relayer) shows the public addresses and ETH balances for the selected network. The relayer uses the executor address for gas. The solver has its own wallet. Copy either address or open it in the network's block explorer. Maker status and open quotes appear when the relayer reports them. Use **Change relayer** to select a relayer URL, or enter the executor address to read fees while the service is offline. This choice applies only to the dashboard.

**Fees earned** groups gross fees by UTC day and asset. Pick one day, seven days, thirty days or the full history. Choose **1 day** to see the UTC date of the latest block or select an earlier date in the calendar. Longer histories combine adjacent days. Select a bar to see its dates and exact total. Public fees include pool payouts to the executor, sponsored deposits, deposit address sweeps and rescues of listed assets. Gas costs and RFQ spreads are excluded.

To include private transfer and consolidation fees, run this on the relayer host with its private environment and a new output path.

```sh
seal-intent-service --env .env export-fees fees.json
```

Choose **Import fee notes** and open `fees.json`. Keep this file private. It contains fee note openings along with the network, pool, executor, fee public key and export time. Re-export with the current service if an older file lacks those fields. Keep the environment and fee spending key on the host.

The dashboard rebuilds commitments locally and counts a fee when it matches the third output of a settled pool transaction. Unmatched notes are excluded. Claiming a fee later does not subtract it from earnings. Idle note shares and public payouts in the same token add together. Aave fee notes are reported separately in shares. Refresh and import a new file to include later fees. For private inventory and fills, [import the maker account](../guides/MAKER.md#check-balances-and-rfq-fills).

## Running on a fresh host

`make init` and `make run` prepare the host before they build. On a new VPS
nothing has to be installed by hand:

1. **Host packages.** `intent-service-rs/host-setup.sh` installs whatever is
   missing: a C compiler, `pkg-config`, OpenSSL headers, `curl`, rustup and
   PostgreSQL, and tor and Kubo for the [mirror](MIRRORS.md) unless it is turned off. It supports `apt`, `dnf`/`yum`, `apk`, `pacman` and Homebrew, uses
   `sudo` when not root, and does nothing on a prepared host. It installs
   PostgreSQL even when a database is configured, so the fallback below has its
   programs; no cluster runs until the service needs one. On Linux with less
   than 2 GB of memory and no swap, it also adds a swap file (see
   [Hardware](#hardware)). Set `SEAL_SKIP_HOST_SETUP=1` to manage the host
   yourself.
2. **Build.** The Makefile pins Rust 1.94.1 (`RELAYER_RUST_VERSION`, the release
   CI tests), installs that toolchain through rustup if needed and compiles the
   service in release mode. It finds rustup
   under `~/.cargo/bin` when your shell has not added it to `PATH`.
3. **Database.** If `SEAL_DATABASE_URL` is empty, `make run` creates a PostgreSQL
   cluster that belongs to the service and writes its settings to the private
   `.env`. Run `make postgres` to do only this step.

The owned cluster lives in a `postgres` directory next to the recovery journal,
or in `/var/lib/seal-intent-service/postgres` when the service runs as root. It
listens on `127.0.0.1` only, on a port chosen once, requires a random password
and TLS, and the service trusts exactly the certificate it generated
(`SEAL_DATABASE_CA`). The service starts it on `make run`, applies the transfer
and intent book schemas, and stops it on a clean shutdown. PostgreSQL does not
run as root: a root service runs it as the distribution's `postgres` account. On
Debian and Ubuntu the package's default system cluster is not created, so
nothing listens on port 5432.

To use a managed database instead, set `SEAL_DATABASE_URL` to its verified-TLS
URL before the first `make run`. The service then creates its tables there and
starts no local cluster. Its role needs `CREATE` on the database. `make run`
tries the configured database first. If it refuses the tables for lack of
privilege, the service creates a cluster of its own, switches to it and says so
in one line; the replaced settings stay in the private `.env` as comments. A database
that is only unreachable is kept, so an outage never moves the service's data. Back up the owned cluster's directory together with
the journal; the intent book can be rebuilt from clients, but stored transfer
ciphertexts cannot.

Run `rustup update stable` to update an existing stable installation.

`make run` builds and starts the Rust intent service directly. Initialization, HTTP,
the order hub, database provisioning, pricing, signing and recovery all run in
Rust. Node, npm, `pg`, `psql` and an external `flock` command are not runtime
dependencies. It prints
the executor address and ETH balance and serves behind your HTTPS proxy. Fund the **address it
prints** with Sepolia test ETH. Funding an empty wallet does not require a
restart. Leave the terminal running. Run `make run` again to resume. Only one
process may run a given executor on this host, and the service port is claimed
before any state changes, so a second instance fails without touching the
journal.

The first Ctrl+C or SIGTERM stops the service within a few seconds: HTTP drains
for at most 3 seconds, the book sweep and the solver stop, and the relayer gets
3 seconds to finish the command in hand. One `shutdown` log line names anything
that could not finish. A second Ctrl+C exits at once. Stopping early is safe:
each transaction is committed to the journal before it is broadcast, and the
next start recovers it.

Started as root for a private `.env` that another account owns, `make run` runs
the service as that account. It ignores an `INTENT_RUNNER` setting.

The existing nginx certificate and renewal configuration are preserved. On a
new host, configure nginx/Certbot to proxy your HTTPS domain to `127.0.0.1:8789`. The Rust service
only binds to loopback and does not change nginx or certificates.

To restart an instance for the same deployment, stop its process, pull the repository and
run `make run`. Keep the existing `.env` and `.local/testnet-v1/relayer/` directory;
do **not** run `make init` again. The Rust service reads the existing encrypted
AES-GCM journal, including signed transactions, nonce reservations and earned
fee notes. The wallet lock also uses the existing executor-specific lock path.

On supported Sepolia deployments, `make run` also starts the
[Sepolia payment dispenser](../../intent-service-rs/SETUP.md#optional-sepolia-payment-dispenser).
Use `make run DISPENSER=0` to disable it. The launcher keeps the selected
deployment and gas policy.

## Hardware

A relayer, with its Tor and IPFS mirror, runs on a small VPS. The minimum is
1 vCPU, 1 GB of memory and 25 GB of disk, such as the smallest DigitalOcean
droplet with Ubuntu. Nothing else needs to run on it.

**With batch settlement.** A relayer that also settles batches
([Batch route](../../intent-service-rs/README.md#batch-route)) needs 2 vCPU and
4 GB. Aggregating sixteen slots took 169 seconds and peaked at 2.5 GB on a
2 vCPU, 4 GiB machine (86 seconds and 4.3 GB on 4 vCPU and 8 GiB). The prover runs
at the lowest CPU and I/O priority and is the first process the kernel kills for
memory, so direct sends, quotes and status pages keep their speed while it runs;
an aggregation killed for memory is retried with every large layer recomputed
instead of kept. On 1 vCPU and 1 GB the relayer runs the direct route only.

**Memory while running.** Measured over half an hour, with the mirror on, a site
the size of the app (264 files, 117 MB) pinned and status pages read every ten
seconds:

| Part                                  | Memory        |
| ------------------------------------- | ------------- |
| The intent service                    | 11 to 19 MB   |
| Its PostgreSQL (8 processes together) | 26 to 44 MB   |
| tor                                   | 6 to 31 MB    |
| Kubo, the IPFS node                   | 100 to 160 MB |
| All of them, once settled             | 175 to 215 MB |

Kubo stayed within the same range while another node fetched the whole site
from it. These figures are resident memory on an arm64 Mac, running the same
programs. PostgreSQL's processes share part of their memory, so their sum
overstates it.

The service keeps each part small: Kubo runs as a DHT client with few
connections, a 128 MB limit for its network layer and a Go memory limit of
256 MiB (see [IPFS on a small host](MIRRORS.md#ipfs-on-a-small-host)). tor drops
circuits when more than 64 MB waits in its queues. PostgreSQL gets 32 MB of
shared buffers, no parallel workers or JIT, and 68 connections, which is the
service's two pools of 16 and room for a command run beside it. A pool
opens its connections only as requests need them. `SEAL_DATABASE_POOL_SIZE` in
the private `.env` sets the pool size, 1 to 32; the cluster's connection limit
follows it.

**Building.** The release build needs 1.2 to 1.5 GB of memory at its peak, in
its last step, which compiles the service itself. A lighter profile without
link-time optimization still needs about 1.3 GB, and even an unoptimized build
needs 1.1 GB, so the profile stays as it is.
On Linux with less than 2 GB of memory and no swap, host setup therefore adds a
2 GB swap file at `/swapfile`, once, and lists it in `/etc/fstab`. It says so
when it does. Set `SEAL_SWAP=0` to skip it and add memory or swap yourself. A
host with one CPU, or less than 2 GB of memory, builds with one compiler job;
set `INTENT_BUILD_JOBS` to choose. On a 1 vCPU droplet a first build takes
about five minutes. `make run` then builds `seal`, the wallet the service proves
with, which takes longer than the service the first time and about 1.2 GB at
its peak. If that build fails, the relayer starts without it.

**Disk.** Rust and the build take about 2 GB. The swap file takes 2 GB. The
IPFS node keeps the last three releases of the site and removes unpinned blocks
once its store passes 1.8 GB. The database and logs are small.

**Ports.** Open TCP 443 for the HTTPS proxy, and TCP 80 if Certbot uses it. Open
TCP and UDP 4001 so other IPFS nodes can fetch the site. tor needs no open
port. The service, PostgreSQL and Kubo's API and gateway listen on loopback
only.

**Turning parts off.** Each line goes in the private `.env`:

- `SEAL_IPFS=0` runs no IPFS node. This saves the most memory.
- `SEAL_ONION=0` runs no tor.
- `SEAL_MIRROR=0` turns the whole mirror off: no site, no tor, no IPFS.

**Fee-note claims** prove in `seal`, which needs much more memory than the
relayer. Its largest proof, combining eight notes, peaks at about 660 MB. A
withdrawal of two notes peaks at about 370 MB. Before a claim, the service
checks the memory Linux reports as available. With less than 800 MB, it waits
and logs `fee_notes_claim_skipped` with the reason `low_memory`. On a 1 GB host,
leave `claimFeeNotes` off, which is the default. The notes stay safe in the
pool, and can be claimed later on a larger machine.

**A host that already runs a relayer** needs nothing done by hand. Stop it, pull
the repository and run `make run`: host setup adds the swap file if the host
needs one, and the new PostgreSQL, tor and IPFS settings apply on that start.
`swapon --show` lists the swap in use.

## Sponsored deposits

Use `POST /relay/deposits/quote` with the owner, position and amount. The quote includes the
maximum fee, the adapter nonce and the deadline. The maximum fee (`maxFee`) is the fee at the
gas price the executor signs with, twice the next base fee plus the tip, kept below the amount.
`networkCost.feeTokenAmount` is the fee at the next block's price: what the deposit costs if gas
holds. Submit the signed request and permit signature to `POST /relay/deposits`. The relayer
checks the signature and nonce, prices and simulates the deposit again, and charges the fee of
that moment, never more than `maxFee`. In `profitable` mode it refuses (`fee_too_low`) only
when gas rose so far that `maxFee` no longer covers the network cost. In `test-subsidy` mode it
never refuses for gas: it pays what `maxFee` does not cover, because Sepolia's median tip jumps
between about zero and 1 gwei from block to block. On Sepolia the quote, `maxFee` and the charge
all price `depositGas` (800,000) at Ethereum mainnet's gas price, as described in
[Sepolia fees at the Ethereum mainnet gas price](#sepolia-fees-at-the-ethereum-mainnet-gas-price).
It then sends the deposit from its executor.
Use `GET /relay/deposits/{id}` to follow the request. The service returns `deposits_off` when
sponsorship is disabled.

## Deposit addresses

Register the address terms with `POST /relay/deposit-addresses`. New registrations require
a listed idle position on every chain. The service derives the address using its configured
factory and watches it for funding. When sweeping is enabled, `GET /relay/info` reports
the active factory as `depositAddresses.factory`. Existing watches on the configured
previous factory retain their original terms and still require a successful quote
from that factory. Read the status from
`GET /relay/deposit-addresses/{address}`. A service with sweeping disabled returns
`deposit_sweeps_off`.

## Logs and fee quotes

The foreground CLI writes JSON with `time`, `level`, `event` and `details`.
Startup, shutdown, operator settings, funding health and public mirror
locations appear immediately. Every five minutes, and on orderly shutdown,
action logs report counts. For example, `solver_fill_confirmed` gives the
number of confirmed fills. `batch settled` totals the batches and settled and
skipped slots. `summary` reports confirmations and failures by operation and
the number of actions in flight or deferred. Only fixed operation and reason
codes label counters. Unknown values become `other`. A log time is the report
time. An abrupt exit can lose the latest counts.

Keep IPs, client hashes, URLs, order and account identifiers, transaction hashes,
amounts, request contents, keys and raw errors out of request diagnostics. Use
`/relay/metrics` for aggregate rates and latency. A user can follow their own
transaction in their wallet. The synthetic batch qualifier alone requests
per-transaction timing on a local development chain and loopback endpoints.
That mode is unavailable on Sepolia and Ethereum.

**State needed for the service.** The journal and database are separate from
diagnostics. The executor needs pending actions, nonce and recovery records to
avoid double execution. Order settlement, deposit watches, delivery of encrypted
memos and optional encrypted backups also require state. A public order and
chain history are observable. Restrict database and backup access. Set
`SEAL_BACKUP_MAX_BYTES=0` to pause new backup copies. This does not erase
existing copies. Never send storage snapshots to analytics or attach them to
bug reports.

**Upgrade.** Stop all older processes sharing the deposit database before
migrating. The migration removes `seal_deposit_addresses.clients`, which held
daily registration counters. It leaves active watches and sponsored deposits
in place. New registration counters live in a bounded in-memory cache of
65,536 identities per process. They reset on a UTC day change, eviction or
restart. Separate lanes have separate budgets. A renewal or full watch list
does not consume quota. A write failure after admission can consume a slot.
The overall watch cap remains in PostgreSQL. Old backups and logs have their
own retention policies.

The owned PostgreSQL server disables statement and bind-parameter logging and
suppresses ordinary error payloads. Check the [logging settings](https://www.postgresql.org/docs/current/runtime-config-logging.html)
of managed databases separately. Audit proxy, CDN, host and monitoring
retention with a synthetic request, including a rejected request. Keep only
aggregate counters. Avoid request-level tracing, crash dumps and support
bundles that capture client data.

A small execution fee to cover gas applies. Review the current quote before
submitting your intent for execution. Request a quote with the desired `feeAsset`
from `/relay/quote`; the response supplies the exact fee, payment asset, executor
and deadline to authorize. For a pool withdrawal, the quoted fee is the gross
underlying amount the vault sends. A token that taxes transfers can credit
less to the executor. The recipient’s signed minimum applies to the separate
recipient payment. Changing the authorized terms requires a new proof or signature.

The service simulates the finished transaction before signing and before each
broadcast attempt. Missing or stale required prices, failed simulations,
insufficient fee coverage, funding or execution budgets prevent execution.
The quoted fee is fixed for the authorized intent; actual gas expenditure can
differ and is not reconciled after execution. Sepolia test-token reference prices
do not establish real profitability. Quote failures log safe stage labels without
provider URLs or credentials.

### Sepolia fees at the Ethereum mainnet gas price

A Sepolia relayer in `test-subsidy` mode quotes and charges every fee at what the action
would cost on Ethereum mainnet. Sepolia's own gas price is a few thousandths of a gwei, and
its median tip jumps a thousandfold between blocks, so a fee at that price says nothing about
mainnet. The relayer reads mainnet's price as it does on Ethereum: the next block's base fee
plus the median tip of the last ten blocks, from `eth_feeHistory`. It prices that against
mainnet's gas: the measurements in `config/measured-gas.json` with their allowance, else
Ethereum's `actionGas` budgets (6 million for a transfer or withdrawal, 6.25 million for a
conversion, 12 million for a consolidation and 6 million for the fee claim). This applies to relayed action quotes,
sponsored deposit quotes, their `maxFee` and charge, and the market swap quote's network
cost. The relayer still signs and pays Sepolia's own gas, with Sepolia's tip, within the
Sepolia `actionGas` budgets. It sponsors the difference. If `config/measured-gas.json` cannot
be used (for example, the contracts changed since it was measured), the relayer logs
`measured gas unusable, quoting Ethereum budgets` and keeps running.

Quotes name the price they used in `networkCost.gasPriceSource`: `ethereum-mainnet`, or
`sepolia` when no mainnet endpoint answered. `/relay/info` shows the source quotes use under
`pricing.gasPriceSource`. Other relayers name their own chain (`ethereum-mainnet`, `base`,
`local`) and price as before.

Nothing needs configuring. The relayer reads public mainnet endpoints in order:
ethereum-rpc.publicnode.com, rpc.flashbots.net, eth.drpc.org and 1rpc.io. Each must report
chain ID 1. One reading serves every fee for 12 seconds. Each endpoint gets 3 seconds and all of
them together get 6. If none answers, fees are priced at Sepolia's own gas price for the next
12 seconds and the log says `mainnet gas price unavailable`. Quoting never stops. To use other
endpoints, set `SEAL_MAINNET_RPC_URLS` in the private `.env` to a comma-separated list. The
logs omit endpoint URLs.

### Pricing and limits: defaults and overrides

A quote charges the network cost plus `serviceMarkupBps`, 1000 (10%) by default.
The relayer's settings live in the JSON file that `SEAL_RELAYER_CONFIG` names in
the private `.env` (`INTENT_ENV_FILE`, `.env` at the repository root by default).
`make init` creates it as `.local/testnet-v1/relayer/wallet-<created>-<id>/config.json`.

That file keeps only the pricing and limits the operator chose, under
`overrides`. These settings are `serviceMarkupBps`, `serviceMarkupBpsByOperation`,
`minimumProfitWei`, `quoteSeconds`, `maxBlockAgeSeconds`, `gasHeadroomBps`,
`maxFeePerGasWei`, `maxTransactionWei`, `dailyBudgetWei`, `rootCommitBudgetWei`,
`feeClaimGas`, `unsignedBytes`, `confirmations` and `workDifficulty`. Each one without an
override takes the running release's default, so a relayer follows a new default
without operator action. `make init` saves none of them. Identity, keys, the
deployment and the other settings stay where they always were.

Set pricing and limits under `overrides`. The service rejects those fields at the top level.

The start log line `operator settings` gives every setting's value and whether it
is the `default` or an `override`. So does `make check-config`. `/relay/info` gives
the same for the pricing settings under `pricing.sources`.

To choose a markup, run this from the repository root with the same
`INTENT_ENV_FILE`, and the same `SEAL_TESTNET_RUN` if the run uses one:

```sh
make set-markup BPS=500
```

The binary's `set` command writes any of the settings above as overrides, and
`FIELD=default` removes one so it follows the release again. A per-operation
markup takes precedence over `serviceMarkupBps` for its operation. For example:

```sh
./intent-service-rs/target/release/seal-intent-service --env .env set \
  serviceMarkupBps=default 'serviceMarkupBpsByOperation={"transfer":250}' minimumProfitWei=0
```

`set` refuses a value the service would not start with and any setting outside
the list above. It saves the file atomically, keeps it private and with its owner,
and prints each change. The recovery journal is not touched. A running service
keeps its current settings until it restarts: stop it and run `make run` again.

### Signed quotes and acceptance receipts

Every quote is signed, and every submission `/relay/submit` accepts (HTTP 202)
carries a `receipt`, so "accepted, never executed" is evidence, not a claim.
Signatures are EIP-712 under the domain `{name: "SEAL Relayer", version: "1"}`:

| Message                                                        | Signed by        | Covers                                                                   |
| -------------------------------------------------------------- | ---------------- | ------------------------------------------------------------------------ |
| `QuoteSigner(address executor,address signer)`                 | the executor     | the certificate: this signer speaks for this executor                    |
| `Quote(bytes32 quote)`                                         | the quote signer | keccak256 of the quote's JSON with `signature` set to `""`               |
| `Acceptance(bytes32 quote,bytes32 request,uint256 acceptedAt)` | the quote signer | the quote, keccak256 of the exact request body, and when it was accepted |

The quote signer is derived from `SEAL_QUOTE_KEY`, so quotes and receipts are
signed by a key that moves no funds. `/relay/info` publishes `quoteSigner: {address,
certificate}`. `make run` signs the certificate at startup with the executor key.
In simulation mode there is no executor key and no certificate: quotes are still
signed but not tied to the executor. A client keeps
the quote, its own request body and the receipt. With the chain showing no
execution of that action by the quote's deadline, they show this executor accepted
it and did not execute it. Only this 65-byte EIP-712 signature is accepted.

## What happens to an intent

1. The frontend requests a fee quote over HTTPS and encrypts its intent.
2. The service authenticates the quote, validates the proof or signature,
   verifies the deployed contracts, and simulates the exact transaction onchain.
3. If the fee covers current costs and execution meets the available balance
   and gas budgets, the service
   signs it, saves exact recovery bytes locally, and broadcasts immediately.
   **It makes no PostgreSQL call on this path.**
4. Valid intents declined because of price, budget, simulation-only policy or
   insufficient ETH are saved encrypted in `seal_deferred.intents` using the
   single supplied database URL. Invalid proofs and expired new submissions
   are rejected without insertion.
5. Deferred intents are rechecked on every new block, soonest deadline first, so
   an RFQ pair that settles within minutes never waits behind slower work. While
   an executor transaction is unmined they wait for it, since each would only
   defer again on its nonce. Intents deferred for `signing_paused`,
   `daily_budget`, `root_commit_budget` or `insufficient_balance` are rechecked by the
   15-second tick instead. Before executing one later, the service removes it from PostgreSQL.
   If deletion cannot be confirmed, it does not broadcast. Expired deferred
   intents are removed.

Acceptance is not confirmation of execution. An accepted intent may execute
before its deadline even after the browser closes. The status response
includes `executionState` (`deferred`, `signed`, `broadcast`, `confirmed` or `rejected`)
and the queue `state` field. Only `confirmed`
indicates successful confirmed execution; clients still reconcile against the chain.
Invalid or expired new intents return HTTP 422, conflicting submissions return
409, and temporary failures return 503 with `Retry-After`. An uncertain response
does not cancel an intent: check status and preserve the original saved request.

PostgreSQL stores deferred intents and, in a separate `seal_delivery` schema,
recipient-encrypted memos. It is not the signing journal. No additional
database logins or password resets are required. A database outage does not prevent immediate
execution; it does prevent storing or promoting deferred intents reliably.
Transfer delivery falls back to an encrypted file. Deleting or expiring an
intent never deletes its memos.

The local encrypted journal under `.local/testnet-v1/relayer/` holds nonce and
budget reservations, pending signed bytes, short-lived status records and the
intent service's own fee-note openings. An uncertain broadcast is recovered by
replaying its exact bytes. The service keeps up to 1,000 recent terminal
statuses for a day, plus still-valid quote IDs and work that can require
recovery. Earned fee notes stay local.

## Upgrade and recover the signing journal

Stop the service and back up the entire relayer directory and its matching
`.env` together before upgrading. Keep both private. Run only one executor
per wallet. Copy the file with the writer stopped so the copy includes a
consistent set of commit markers and records.

The service can read the previous encrypted snapshot. Opening it leaves it
unchanged. The first successful save upgrades the file to `SEALJNL2`. Older
binaries cannot read the new format. For a rollback, use a compatible build
with the **latest** journal. Never delete a journal or restore an earlier
copy to free a nonce. Even a valid older backup may omit signed transactions
or spending reservations.

This version also records pending gas charges. A build from before `rootCommitBudgetWei`
can stop at startup on an incremental journal entry with an unknown `charges` field.
If that happens, restart the compatible build with the same directory and journal.
To adjust the cap, change `rootCommitBudgetWei` in the policy overrides.

Each save normally appends the changes to the encrypted checkpoint and
syncs them before updating two authenticated commit markers. The service
waits for both markers to sync before broadcasting. At most 512 edits are
replayed. A size limit, a deployment switch or an interrupted save can
trigger a fresh checkpoint sooner. The journal remains one file. The
`.bak` files created on a deployment switch belong to the previous pool.

After an interruption restart with the same settings and journal. The
reader accepts only the complete authenticated history up to the committed
end. If recovery or a save fails, stop signing, preserve the directory,
check storage and confirm the wallet, network, pool and encryption key.
Resolve the error before restarting. Do not truncate or edit the file.

## Enable the memo store

After reviewing the migration
([030_memo_store.sql](../../intent-service-rs/migrations/030_memo_store.sql), which creates the
memo store and drops the envelope archive tables): `make run` applies it on every start,
with the account backup schemas, and it is repeatable. A configured database whose role may not
create tables logs `database schema not applied`; run the migration once as the
database owner, then restart:

```sh
make delivery-migrate
make run
curl --fail https://intent.sealpool.app/archive/health
```

The migration reads the existing private `.env` and uses `SEAL_DATABASE_URL`.
It creates only the `seal_delivery` schema and leaves existing logins,
passwords and account backups unchanged. A separate server-only `SEAL_TRANSFER_DATABASE_URL` is optional.
Do not put either URL in frontend variables. The browser uses HTTPS `/memos/*`, `/history/logs`
and `/archive/backup/*` endpoints.
Add these routes to the existing HTTPS server block (preserve certificates and
the other routes), then run `sudo nginx -t && sudo systemctl reload nginx`. An
existing host whose `/relay/` route has no limit of its own must be edited and
reloaded too: the startup check below reads routes, sends no body and can't notice.

```nginx
# Apply to the entire virtual host, including errors and unknown routes.
access_log off;
error_log /dev/null;
location /relay/ {
    client_max_body_size 288k;
    include /etc/nginx/snippets/seal-relayer-proxy.conf;
}
location /memos/ {
    client_max_body_size 4k;
    include /etc/nginx/snippets/seal-relayer-proxy.conf;
}
location /history/ {
    client_max_body_size 1k;
    include /etc/nginx/snippets/seal-relayer-proxy.conf;
}
location /archive/ {
    client_max_body_size 2m;
    include /etc/nginx/snippets/seal-relayer-proxy.conf;
}
```

Forward to `127.0.0.1:8789`. Check the effective nginx configuration for
location-level log overrides and other listeners, including the HTTP redirect.
[Disable access logs](https://nginx.org/en/docs/http/ngx_http_log_module.html#access_log)
and suppress raw request errors, which can include IPs and paths. The example
discards virtual-host error messages. Use status counts for monitoring. Disable
request and response buffering to disk in the shared proxy snippet. The
server-wide limit is 64 KiB, so each route needs its own limit.

- 288 KiB on `/relay/`, the service's own limit (`MAX_BODY`, 294,912 bytes). A
  hash-based pool submission is sealed into one of two size classes: 96 KiB for
  one proof and its memo (a transact proof is about 79 KB) and 192 KiB for two
  (a consolidation, about 85 KB, with the transact that pays for it). The
  ciphertext travels in base64, so the larger class is a body of about 263 KB.
- 4 KiB on `/memos/`: one 1,502-byte memo per `PUT`.
- 1 KiB on `/history/`, which only serves reads.
- 2 MiB on `/archive/` for account backups (one fixed 1 MiB copy per upload,
  under `/archive/backup/`).

Each relayed transaction carries one proof: about 82 KB of calldata for a
transact and 89 KB for a consolidation, under the 128 KiB that Geth and Reth
accept into their mempools. `unsignedBytes` (default 98,304) is the transaction
size at which the relayer prices Base's L1 data fee; the service accepts 4,096
to 294,912. On Base the wallet allows that fee for 131,072 bytes per relayed
transaction (twice that for a consolidation or an RFQ settlement), so it can
refuse a relayer set above 131,072
([wallet fee limits](RELAYER.md#wallet-fee-limits-on-ethereum-and-base)).

On every start the service reads its own public origin (`SEAL_RELAYER_ORIGIN`)
through the proxy, once for each of `/healthz`, `/relay/info`, `/archive/health`
and `/archive/backup/info`, and logs either `public routes reach this relayer`
or `public proxy check failed` with each problem and the fix. Reloading the
proxy is enough after a fix; the next start checks again. Find the active HTTPS `server` block with `sudo nginx -T`, keep that output private, and
back up the configuration outside nginx's included directories before editing.
Preserve the certificates, other routes and default-deny location. If the host
has no proxy snippet, use these directives inside the location instead:

```nginx
proxy_pass http://127.0.0.1:8789;
proxy_http_version 1.1;
proxy_request_buffering off;
proxy_buffering off;
proxy_max_temp_file_size 0;
proxy_connect_timeout 5s;
proxy_read_timeout 40s;
proxy_send_timeout 15s;
proxy_set_header Host $host;
proxy_set_header X-Real-IP $remote_addr;
proxy_set_header X-Forwarded-For "";
proxy_set_header Forwarded "";
proxy_set_header X-Forwarded-Proto "";
proxy_set_header Connection "";
```

Keep access and body logging disabled and the backend bound to loopback. Do not
add CORS headers in nginx: the Rust service already answers every origin with
`Access-Control-Allow-Origin: *`. An nginx reload is sufficient for a route fix; restarting the intent service
alone cannot fix a route nginx rejects. If validation fails, restore the saved
configuration and validate it before reloading.

These read-only checks need no payment, wallet or transaction:

```sh
curl --max-time 10 -i -H 'Origin: https://app.sealpool.app' \
  'https://intent.sealpool.app/relay/info'
curl --max-time 10 -i -H 'Origin: https://app.sealpool.app' \
  'https://intent.sealpool.app/archive/health'
curl --max-time 10 -i -H 'Origin: https://app.sealpool.app' \
  'https://intent.sealpool.app/memos/feed?after=0&limit=1'
curl --max-time 10 -i -H 'Origin: https://app.sealpool.app' \
  'https://intent.sealpool.app/history/logs?after=0&limit=1'
curl --max-time 10 -i -X OPTIONS \
  -H 'Origin: https://app.sealpool.app' \
  -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: content-type,x-seal-work' \
  'https://intent.sealpool.app/relay/submit'
```

`/relay/info` must keep the existing chain, pool, executor and submission key.
`/archive/health` must return JSON from the Rust service; healthy storage
reports `readable: true` and `writable: true` with HTTP 200.
`/memos/feed` must return HTTP 200 with `entries`, `next`, `hasMore` and `head`; an
empty `entries` array is valid. `/history/logs` must return HTTP 200 with `fromBlock`, the
pool's deployment block.
A caught-up feed read (`wait`) is held for up to 25 seconds, so a proxy in front must allow
responses that slow; nginx's default `proxy_read_timeout` of 60 seconds does. Each response must include
`Access-Control-Allow-Origin: *`, and the OPTIONS response must permit POST with
the requested headers. An nginx HTML 404 without
that header means the route is missing, not a wallet connection error. Compare
with the same routes on `http://127.0.0.1:8789` from the host: loopback success
with a public nginx 404 means the edited server block is not the active one; a
Rust JSON 503 means the route works but delivery storage needs investigation.

A missing schema reports delivery unavailable while the intent service's immediate
execution path remains available. `/healthz` checks HTTP service liveness;
`/archive/health` checks storage readability and write headroom independently.
Read memos by `memoHash` ([The hash-based pool](#the-hash-based-pool)).
To copy other relayers' memo stores, list them as `"archivePeers": ["https://intent.example.org"]`
(at most eight HTTPS origins): each memo is kept only when a finalized event in this relayer's own
history backs it. See [Transfer delivery](../protocol/TRANSFER_DELIVERY.md)
for fallback, retention, replication and tests.

## Account backups

The service also keeps users' encrypted account backups (see [Automatic Backup](../guides/BACKUP.md)).
`make run` initializes the private backup tables in the `seal_backup` schema of the main database. [Backup schema](../../intent-service-rs/migrations/017_account_backup_private.sql)

What the relayer stores per slot: one copy of exactly 1 MiB of ciphertext, its 16 KiB one-time
signature and its erase commitment; or, once erased, only the erase token. Slots are written once.
There is no index, no time and no order: a slot is found only by its ID, which only the owner's
words produce. Nothing stored names an account or can be decrypted here, and slot IDs are never
logged. Storage is capped at 8 GiB by default (`max_bytes` in `seal_backup.state`); a full relayer
refuses uploads with HTTP 507. One client may store 64 new copies a day (the app uploads about four);
Tor clients that share one identity may store 512 together. Over that, an upload gets HTTP 429.
The count is kept in memory under the keyed client hash and starts again each day. Uploads raise
the admission work under load like other writes. Reads of backup slots have 16 places of their own,
so a slow backup peer can't hold up quotes and submissions.

### Set a backup budget

Set `SEAL_BACKUP_MAX_BYTES` in the private environment on **every** instance sharing
the database. Use the lower of this setting and the database's `max_bytes` as the
effective limit. Leaving the variable unset preserves the database policy. Zero pauses
growth while preserving reads, identical retries and owner erasures. Restart the
instances after a change. Lowering a limit leaves every existing copy intact.

One live copy counts 1,064,960 bytes including the signature. This limit covers payloads.
Plan separately for indexes, erase records, WAL, dead tuples, maintenance and growth of
the core relayer tables. Measure space on the **database host**, including the WAL volume.
Keep a reserved amount for settlement even during a restore. A database administrator
can give the backup tables a dedicated volume and monitor its free space separately.

1. Read `SELECT total_bytes, max_bytes FROM seal_backup.state WHERE id` and measure
   free space. Use a disposable store to measure peak physical growth per additional
   slot under uploads, erasures and recovery. Use the smallest headroom across volumes.
2. After subtracting the reserve, divide free bytes by peak bytes per slot and round
   down. Add that many payloads to `total_bytes`, capped at the shared database limit.
   If the reserve or growth measurement is unknown, set the override to zero until
   the operator approves a budget.
3. Confirm `/archive/backup/info` reports `readable`. It reports `writable` only below
   90% usage with room for a whole copy. Pass each archive origin as `--backup`
   to the [external probe](INCIDENTS.md#external-probe). Alert on either flag clearing and on physical
   free space approaching the reserve. At capacity, redirect new backups to an
   independently operated archive or save a folder copy. Check recovery there first.

The client keeps its latest three generations on each successful destination.
The server retains a slot until owner erasure. Automatic eviction and time-based
expiry need a separate retention decision because they can remove the only copy
and introduce timing information. Record the archive operators, capacity and an
offline recovery rehearsal in the release review before promising redundancy.

### Backup endpoints

| Route                             | Purpose                                                                                                                                |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /archive/backup/info`        | `format` (`seal-backup-v2`), `bucket`, `peers`, `readable`, `writable`.                                                                |
| `GET /archive/backup/{id}`        | `state` `stored` (`data`, `signature`, `erase`) or `erased` (`token`). 404 if none here or at a peer; `?local` asks this relayer only. |
| `POST /archive/backup/{id}`       | `{"data", "signature", "erase"}`. Needs proof of work (`x-seal-work`); each proof is spent once.                                       |
| `POST /archive/backup/{id}/erase` | `{"token"}`: erases the copy when `SHA-256(token)` is its erase commitment.                                                            |

The app and peer relayers use these `/archive/backup/` routes; `/backup/` serves the same routes as
an alias.

A write is stored only if its Lamport signature, over the slot, the erase commitment and the data,
proves the slot's ID (`storage/backup.rs`): 403 otherwise, the first write included, so a slot
can't be squatted. A slot already holding another copy answers 409; the same write again, 200.
Write authorization is hash-based.

To read other relayers' backups through, list their origins in the private `.env`:

```sh
SEAL_BACKUP_PEERS=https://relay-a.example,https://relay-b.example
```

Without `SEAL_BACKUP_PEERS`, the relayers in the configuration's `archivePeers` (the ones whose
memo stores this relayer copies) are its backup peers too. The variable overrides that
list; set it empty for no backup peers. Up to eight HTTPS origins are accepted.

For a missing slot the service asks its peers for that slot alone (`?local`). It checks the
signature before returning a copy. Both copies and erase tokens from peers stay off local
storage. A peer read adds no replica. The app selects its own upload targets.

The `/archive/` route above, with its 2 MiB limit, already carries backups: one base64 write is
about 1.4 MB. Read-only check:

```sh
curl --max-time 10 -i -H 'Origin: https://app.sealpool.app' \
  'https://intent.sealpool.app/archive/backup/info'
```

## Testnet and later production networks

Initialization uses the checkout's hash-based Sepolia deployment
(`config/sepolia`) unless `SEAL_TESTNET_RUN` selects another, and
starts in `simulate` mode. Review the deployment and change its configuration to
`test-subsidy` before signing with test ETH. Fund the Sepolia executor with test ETH and the registered Aave test USDC and USDT. The built-in private quote maker refills each idle balance to 50,000 tokens from that inventory. Use the token addresses in [the deployment profile](../../seal-pool/packages/contracts/deployments/profiles/position-sepolia.json). The initial limits are 0.1 test ETH
per transaction and 0.2 per UTC day. Test-token fees cannot establish real
profitability. Initialization does not enable mainnet signing.

The native engine also supports Ethereum L1 and Base profitability policies:
validated prices, fee collection costs, a profit floor, budget limits and, on
Base, L1/operator gas and sequencer checks. Those deployments still need their
own reviewed contract configuration, price feeds and funded executor before
activation. `make init` does not automatically enable mainnet chains.

## Executor lanes

One executor signs one transaction at a time. For more throughput, run several
**lanes**: independent `make run` instances, each with its own executor key,
journal and `.env`, sharing one PostgreSQL database, with `"laneReservations":
true` in every lane's configuration. Each lane is a relayer of its own to clients,
which spread actions across the relayers they list.

A lane signs a transaction only after it holds every note the transaction spends
in `seal_lanes.reservations`, in one database transaction. A note another lane
holds refuses the action with `inputs_reserved` (`intent inputs reserved`, "another
executor lane holds these notes"), so two lanes never broadcast spends of one note
and never burn gas on the loser. A reservation is released when its action ends,
and expires at its quote's deadline if a lane stops. A lane re-reserves its own
actions after a restart. The key is sha256 of the chain, the pool and the
nullifier, never the nullifier itself. A lane without its database signs nothing.
Set it on every lane or on none.

## Key separation

Each key lives only where it is used. A host that is broken into loses only what
its own keys can do.

| Key                                             | Where it lives                    | What it can do                                            |
| ----------------------------------------------- | --------------------------------- | --------------------------------------------------------- |
| `SEAL_EXECUTOR_PRIVATE_KEY`                     | the signing host (`run`)          | spend the executor's ETH and tokens; sign relayed actions |
| `SEAL_QUOTE_KEY`                                | the signing host (`run`)          | sign quotes and receipts; it moves no funds               |
| `SEAL_ADMISSION_KEY`                            | the signing host (`run`)          | issue proof-of-work challenges                            |
| `SEAL_SUBMISSION_SEED`, `SEAL_FEE_VIEWING_SEED` | the signing host (`run`)          | open submissions and fee notes                            |
| `SEAL_FEE_SPEND_KEY`                            | only to export or claim fee notes | spend earned fee notes                                    |
| `SEAL_SOLVER_PRIVATE_KEY`                       | the `solver` process              | sign fills; holds only the filler's float                 |
| the treasury reserve key                        | the signing host, mainnet only    | top up the executor                                       |
| the onion key (`hs_ed25519_secret_key`)         | the onion host                    | publish the onion address                                 |
| the cold wallet                                 | offline, never on a relayer host  | receive earnings (`treasury.cold`)                        |

- **Onion key off the signing host.** Run `seal-intent-service mirror` with
  `SEAL_ONION=1` on another host, and set `SEAL_ONION_REMOTE=1` on the signing
  host: it then runs no tor, and `SEAL_SITE_BIND` may be a private-network address
  (RFC 1918, 100.64.0.0/10 as WireGuard and Tailscale use, or an IPv6
  unique-local address, never a public one) that the onion host's torrc forwards
  to: `HiddenServicePort 80 10.0.0.2:8790`. Keep that link on a private network
  or a tunnel. With per-circuit limits on (the default) and
  `HiddenServiceExportCircuitID haproxy` in the remote torrc, each circuit is
  still limited on its own.
- **Cold fee sweep.** With `treasury.cold` set to an address whose key no relayer
  host holds, a healthy executor (above its floor) sends its token earnings there
  once each is worth `minSwapUsd`, and its ETH above `coldAboveWei` (default twice
  `executor.targetWei`) down to its target. It logs `cold_swept`. Hot keys then
  hold only working capital. Below the floor the treasury converts tokens to ETH
  as before.

## Tor and IPFS mirrors

A relayer hosts the app by default. `make run` serves the published wallet release or a local package as an onion service and pins it on IPFS. When neither is available and no release policy is configured, the launcher builds and caches the committed wallet for the selected network. The onion address also serves this relayer's API, so Tor users relay through it without leaving Tor. Host setup installs tor and Kubo; `SEAL_MIRROR=0` in the private `.env` turns the mirror off, and `SEAL_ONION=0` or `SEAL_IPFS=0` turns off one part. See [Tor and IPFS mirrors](MIRRORS.md).

## Any site may call the service

The service answers every browser origin: a mirror, an IPFS gateway, a fork of the
app or a script. Responses carry `Access-Control-Allow-Origin: *` and never
`Access-Control-Allow-Credentials`; the service uses no cookies, so a page gains
nothing by calling it from a user's browser. Writes are protected by what they
carry, not by where they come from: proofs, signatures and admission work. Each
admission stamp (`x-seal-work`) admits one write and is then spent until it
expires, on `/relay/quote`, `/relay/submit`,
`PUT /memos/{memoHash}`, `POST /archive/backup/{id}`, and, with the
market, `/relay/intents`, `/relay/intents/cancel`, `/relay/deposit-addresses` and the RFQ writes
(`/relay/rfq/quote`, `/relay/rfq/accept`). A replayed stamp gets the same 428
challenge as a missing or invalid one. A client told to wait (429) keeps its stamp.
The relayer checks the body and local terms before spending work. A malformed
request leaves the stamp unspent and starts no cooldown. Each client address or
exported Tor circuit has a separate bucket for validated writes. It holds 60
writes and refills at one per second across the write routes. A backup attempt
reserves one write before its database transaction. The database commits the
stamp with the copy. Tor users on a service without exported circuits share
its existing 3,000-request minute budget.

Validated requests for background RPC work also share 120 credits per
minute per client, refilling at two per second. A Tor service without
exported circuits shares 6,000 credits per minute across its clients.
Weights reflect the work a route can request. Cache hits and provider
retries can change the number of upstream calls.

| Request | Credits |
| --- | ---: |
| Direct or batch fee grid | 1 |
| Register a deposit address | 2 |
| Check a book cancellation | 3 |
| Publish an intent, quote or submit a deposit | 4 |
| Quote a market swap through the book | 6 |

When credits are short the client receives HTTP 429 with `Retry-After`.
The request keeps its work stamp and write token and starts no cooldown.
Submitting an already priced direct spend, status polls and local storage
do not use those credits. The RPC scheduler reserves capacity for signing,
broadcast and recovery across all clients.

Book publication, market pricing and deposit quotes share the fee grid's
observed head. A newer block announcement, an observed replacement at the
same height or an expired snapshot forces another read. Cancellation and
the signing engine still read their own heads.

The relayer shares one adapter validation per block hash, adapter and exact
encoded intent, including the proof and both nullifiers. Local proof and
storage checks still apply. A transaction simulation can reuse a named
contract revert from the same block hash, executor, target, calldata and gas
cap. The engine still checks canonicality before refusing it and re-simulates
every success. RPC errors, unrecognized reverts and failures of estimates
or access lists are retried. Each cache keeps up to 512 entries for one
block in memory. Further keys run without retention.

A client waits 2 seconds between two quotes and 15 seconds between two writes of
another kind, such as two submissions;
sooner, it is told 429 `Intent service cooldown` with `Retry-After`. Tor clients,
which share one onion identity, have no cooldown.

There is no origin allowlist, and the configuration has no `origins` field.

### Limits per client

For rate limits the relayer uses a keyed hash of the client address or
trusted proxy’s `X-Real-IP` (an IPv6 /64), or a Tor circuit identifier.
A fresh random key exists only in memory for this process. It changes on
restart and is separate from the admission key. Each client has a budget of 180 private requests a minute, and a
separate one of 150 status polls (`GET /relay/status/{id}`) a minute, so a wallet
following its actions does not spend the rest. Each budget is a token bucket that
refills continuously, so a client over it waits seconds, not the rest of a minute.
A client may also hold `limits.writeSlotsPerClient` writes in progress at once; a
client over any of these gets 429 with `Retry-After`. The service keeps budgets for
the 32,768 clients seen most recently; a new client replaces the one seen least
recently and is never refused for being new.

The service works on at most `limits.requestSlots` requests at once (quotes,
writes, and reads that need the database or the chain), and on
`limits.backupReadSlots` account backup reads apart from them, since those may wait
for peers. A request that finds every slot busy waits up to
`limits.slotWaitMillis` for one, then gets 503 `service_at_capacity` with
`Retry-After: 2`. Reads answered from memory take no slot: `/healthz`,
`/relay/info`, `/relay/metrics`, `/history/logs`, `/memos/feed` and
`/relay/status/{id}`. A write's body must arrive within `limits.bodyReadSeconds`,
before it takes a slot: a client that trickles a body holds only its own write
slot, and gets 408 at the deadline.

Admission work grows with load. Above `limits.workLoadPerMinute` admitted writes a
minute, each challenge asks for one more bit for every doubling of the rate, up to
`limits.maxWorkDifficulty`. Only writes whose work was spent count, so raising the
cost for others costs work too. A stamp solved before the cost rose is answered with
a fresh 428 challenge. The cost falls back within two quiet minutes.

Onion clients share one budget of 3,000 requests a minute, because tor gives no
client address. The service's own tor tells the API
each connection's circuit (`HiddenServiceExportCircuitID haproxy`, a PROXY protocol
line), and each circuit is then held to a client's limits as well, inside the
shared budget. A Tor client that opens new circuits pays tor's circuit and
proof-of-work cost for each. Connections without the PROXY line, such as the
operator opening the local site, keep the shared budget. It is on by default;
`SEAL_ONION_CIRCUITS=0` turns it off.

The `limits` object in the service configuration holds these settings and the
order hub's below. Every one is optional.

| Setting               | Default                               | Meaning                                                                                     |
| --------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------- |
| `writeSlotsPerClient` | `4`                                   | Writes one client may have in progress at once, 1 to 64.                                    |
| `bodyReadSeconds`     | `10`                                  | Seconds a client has to send a body, 1 to 60.                                               |
| `requestSlots`        | `32`                                  | Requests the service works on at once, 1 to 1024. Memory reads take none.                   |
| `backupReadSlots`     | `16`                                  | Account backup reads in progress at once, 1 to 256.                                         |
| `slotWaitMillis`      | `2000`                                | Milliseconds a request waits for a slot before 503, at most 10000.                          |
| `workLoadPerMinute`   | `300`                                 | Admitted writes a minute above which work grows. `0` keeps `workDifficulty` fixed.          |
| `maxWorkDifficulty`   | `workDifficulty` + 4, at most 25      | The hardest work asked for under load.                                                      |
| `minimumIntentUsd`    | 1 on Ethereum, Base, Sepolia, else 5  | The minimum order value in dollars before adjustments for busy pairs.                       |
| `pairIntents`         | `2000`                                | Open intents one pair may hold.                                                             |
| `pairDoublingIntents` | `250`                                 | Each time a pair gains this many open intents, the value needed to join it doubles.         |
| `preverifyProofs`     | `true`                                | Verify intent proofs locally before the adapter's `validate`.                               |
| `proofKeys`           | none                                  | Production profile bundle directories, or extra development key directories. At most eight. |

## Frontend and health

A deployed frontend uses the HTTPS origin in its `relayerUrl`, such as
`https://intent.sealpool.app`. It discovers the public encryption key there and
verifies the chain/pool binding. TLS authenticates this discovery; a separately
pinned submission key is not used when discovery succeeds. Replacing an executor
for the same pool and endpoint therefore needs no frontend rebuild. A new pool
requires matching frontend deployment configuration. Reload the UI after
restarting the intent service. The browser-only sandbox does not send intent service transactions.

```sh
curl --fail https://intent.sealpool.app/healthz
curl --fail https://intent.sealpool.app/relay/info
```

`/healthz` indicates the HTTP service is running; the printed balance and the
per-intent policy checks determine whether it can execute. Confirm that
`/relay/info` reports the expected pool, adapters and operations before
publishing intents. Publishing the website does not restart this service.

Two public reads serve a status page, such as the app's
[Status page](../guides/APP_TOUR.md#status), from any origin, cached for 5 seconds.
Neither says anything about a user.

- `/relay/health` reports what this relayer holds and how its work went: chain head
  age, executor balance and nonce, solver state and balance, open and deferred
  intents, and the last day's confirmed, failed and in-flight actions.
- `/relay/checks` loads, from this server, each way of reaching SEAL: the relayer
  itself, the RPC, any sites the operator names, the onion mirror through tor, and the IPFS
  copy through this node and the public `dweb.link` gateway. Each entry is
  `{name, ok, latencyMs, checkedAt, detail}`, where `ok` is `null` for a mirror
  that is turned off or still being checked. The answer also gives the onion
  address and IPFS CID. Checks run on demand at most once a minute.

Set `SEAL_STATUS_SITES` in the relayer's private `.env` to monitor specific sites.
The app recognizes the names `app`, `landing` and `docs`. For the hosted SEAL sites,
use the following setting.

```sh
SEAL_STATUS_SITES=app=https://app.sealpool.app,landing=https://sealpool.app,docs=https://docs.sealpool.app
```

Leaving the setting empty skips all three sites. Each site you enable sees
the relayer's IP address.

For an optional second IPFS check, set `SEAL_STATUS_IPFS_FALLBACK` to a subdomain
gateway suffix such as `ipfs.example.org`. The relayer tries
`https://<cid>.ipfs.example.org/` only if the primary gateway fails. A successful
retry sets `fallback` to `true` on the public gateway entry. Each gateway backs off
independently after HTTP 429. The delay defaults to five minutes. A numeric
`Retry-After` sets it to between one minute and one hour.

The `history` field in `/relay/checks` reports the last finalized block indexed
(`through`) and whether the last read failed or the index reached its size limit
(`delayed`). It is `null` if the deployment block is unknown. A null `through`
is normal until the first successful scan of finalized pool blocks. If progress
stalls, check that `SEAL_RPC_URL` serves `eth_getLogs` from the pool's deployment
block. A fresh chain head alone cannot establish that older logs are available.
Restart the relayer after changing settings and verify both responses.

```sh
curl --fail https://intent.sealpool.app/relay/health
curl --fail https://intent.sealpool.app/relay/checks
```

## RPC budget and metrics

One RPC client serves the whole service: admission, the signing engine, the order
book sweep, the solver and the treasury share its connections and one rate
limit. Signing, broadcasting and admission go first; the book sweep, the
deployment refresh, the block watch and status reads wait while any of them do,
and always leave a quarter of the limit to them. Set the limit in the private
`.env`:

| Setting              | Default                                | Meaning                         |
| -------------------- | -------------------------------------- | ------------------------------- |
| `SEAL_RPC_RATE`      | `10` (none for a node on `127.0.0.1`)  | Requests per second; `0` is off |
| `SEAL_RPC_BURST`     | twice the rate                         | Requests sent at once           |
| `SEAL_BLOCK_POLL_MS` | `4000` (`1000` on Base, `500` locally) | How often the block is polled   |

Ten a second suits a free Alchemy or Infura key. A paid key can take more.

The pool history scan and the memo store's upkeep run in the background and yield to
signing, admission and quotes. `/relay/health` is computed at most once every five
seconds: requests that arrive while it is computed wait for that answer and share
it.

For a load test, `scripts/ops/relay-load.ts` replays status polls, `/relay/info`,
`/relay/health`, feed long-polls and optional quotes from many virtual clients
against a local relayer and reports throughput, p50 and p99 per route, and the
429s and 503s. Run it against your own local `make run` only.

- **Retries.** A request refused with HTTP 429 or 5xx, a dropped connection, a
  JSON-RPC `-32005` (limit exceeded) or `-32603` (internal error), or a backend
  that has not reached the block asked about (`header not found`, `unknown
block`), is retried after 0.25, 0.75 and 2 seconds. One 8-second deadline
  covers a request and all its retries, so an action's few requests finish
  inside the 45-second HTTP guard. A contract revert is an answer and is never
  retried.
- **One block per read.** A head read names a block; every state read for it
  (`eth_call`, `eth_getCode`, `eth_getBalance`, `eth_getTransactionCount`)
  names that block by hash, so a load-balanced backend that has not seen it
  refuses rather than answering for another block. The canonical checks around
  each simulation still confirm the block is the chain's.
- **Deployment check.** The pinned contracts are checked at startup (about 90
  calls) and again in the background every eight minutes, before the ten-minute
  pass expires, so no request waits for the check.
- **Block watch.** One `eth_blockNumber` poll wakes the engine on each new block.
- **Log ranges.** `eth_getLogs` (the pool history, the order book's fill sweep,
  a maker's settlement check) asks for at most 2,000 blocks. A provider that refuses a
  range for its size (-32005, -32602, HTTP 413, an answer over 2 MiB, or a
  message such as Alchemy's free-tier "up to a 10 block range") gets a smaller
  one: the limit it names, else halfway between the largest span it answered and
  the one it refused. The client keeps that span for every later query and never
  asks for a span it refused, so a free-tier endpoint costs a few refusals once,
  then none. An hour after the last refusal it tests a larger span once. Any
  other failure is returned, not retried with a smaller range. The log line
  `rpc log span learned` and the gauge `seal_rpc_log_span_blocks` show the span.

`GET /relay/metrics` serves the service's own health in the Prometheus text
format. Serving it makes no RPC call, and nothing in it is about a user.

| Metric                                                                                                | What it counts                                                                                                                                 |
| ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `seal_rpc_requests_total{method}`                                                                     | Requests, each once however often retried                                                                                                      |
| `seal_rpc_retries_total{method}`                                                                      | Attempts repeated                                                                                                                              |
| `seal_rpc_errors_total{method,kind}`                                                                  | Failures after retries: `unavailable`, `timeout`, `lagging`, `rejected`, `invalid`, `revert`, and `range` for a log query refused for its size |
| `seal_rpc_log_span_blocks`                                                                            | Blocks one `eth_getLogs` asks for, learned from the provider                                                                                   |
| `seal_rpc_log_span_refused_blocks`                                                                    | The smallest span the provider refused in the last hour                                                                                        |
| `seal_batch_transactions_total{kind}`, `seal_batch_actions_total{kind}`, `seal_batch_gas_total{kind}` | Batched transactions sent (`intent_fill`), their actions and their gas: actions per transaction and gas per batch are the ratios               |
| `seal_rpc_request_duration_seconds`                                                                   | Latency histogram by `method`, retries included                                                                                                |
| `seal_admission_total{stage}`                                                                         | `submitted`, `work_required`, `accepted`, or the refusal code (`rpc_unavailable`, `deployment_unavailable`, …)                                 |
| `seal_deferrals_total{reason}`                                                                        | Intents deferred, by reason                                                                                                                    |
| `seal_deferred_records{reason}`                                                                       | Intents deferred now, by reason                                                                                                                |
| `seal_executor_next_nonce`, `seal_executor_latest_nonce`                                              | The nonce signed next, and the mined count                                                                                                     |
| `seal_executor_nonce_lag`                                                                             | `next - latest`: signed transactions not yet mined                                                                                             |
| `seal_executor_nonce_lag_blocks`                                                                      | Blocks `latest` has been behind `next`; 0 when not                                                                                             |
| `seal_executor_balance_wei`                                                                           | The executor's balance                                                                                                                         |
| `seal_executor_runway_days{basis}`                                                                    | Days the balance lasts at the full daily budget (`budget`) or the last week's average spend (`spend`)                                          |
| `seal_chain_head_number`, `seal_chain_head_age_seconds`                                               | The newest head read and its block's age                                                                                                       |
| `seal_request_slots_in_use{class}`, `seal_request_slots{class}`                                       | Slots held now and slots there are: `request` and `backup_read`                                                                                |
| `seal_capacity_refusals_total{class}`                                                                 | Requests refused 503 because no slot came free within `slotWaitMillis`                                                                         |
| `seal_rate_limited_total{budget}`                                                                     | Requests refused 429: `client`, `status`, `book`, `onion` or `writes` (write slots per client)                                                 |
| `seal_db_pool_connections{state}`                                                                     | The main database pool: `in_use`, `idle` and `max`                                                                                             |
| `seal_db_pool_waiting`                                                                                | Requests waiting now for a database connection                                                                                                 |
| `seal_engine_queue_depth`, `seal_engine_queue_capacity`                                               | Submissions waiting for the signing engine in `run`, and the queue's size                                                                      |

nginx already forwards `/relay/`, so the route needs no proxy change. Suggested
alert rules:

```yaml
groups:
  - name: seal-relayer
    rules:
      - alert: SealHeadStale
        # The newest head is older than the service accepts (maxBlockAgeSeconds, 120 here).
        expr: seal_chain_head_age_seconds > 120
        for: 2m
      - alert: SealNonceStuck
        # A signed transaction has stayed unmined for more than two blocks.
        expr: seal_executor_nonce_lag > 0 and seal_executor_nonce_lag_blocks > 2
        for: 1m
      - alert: SealExecutorRunway
        # Less than a day of the daily budget left in the executor.
        expr: seal_executor_runway_days{basis="budget"} < 1
        for: 10m
      - alert: SealRpcFailing
        # A log range refusal is how the span is learned, not a failure.
        expr: sum(rate(seal_rpc_errors_total{kind!~"revert|range"}[5m])) > 0.2
        for: 10m
```

`nonce gap repair delayed` and `solver_waiting` name an RPC failure as such: the
reason starts `rpc_` (`rpc_unavailable`, `rpc_timeout`, `rpc_lagging`,
`rpc_rejected`) and `rpcMethod` names the request, so a flaky endpoint is not
mistaken for a nonce problem.

## Order hub

When the service configuration names an `intentAdapter`, the same process is the
order hub for Dutch-auction intents (see [ZK intents](../protocol/ZK_INTENTS.md)).
`/relay/info` reports the adapter.

| Endpoint                     | Purpose                                                                    |
| ---------------------------- | -------------------------------------------------------------------------- |
| `POST /relay/intents`        | Publish an intent. Requires the admission work header, like other writes.  |
| `GET /relay/intents`         | Open intents, oldest first, proofs included. `after` and `limit` paginate. |
| `GET /relay/intents/{id}`    | The hub's last known state of one intent.                                  |
| `POST /relay/intents/cancel` | Close an intent whose note was spent: `{id}`.                              |
| `POST /relay/intents/quote`  | A market swap's auction terms, priced so this relayer's solver fills it.   |

An intent is the SDK's `{terms, proof, pv, memoHash, hint}`: the adapter's ten terms and
the owner's transact proof, which withdraws the sold position to the adapter for the
intent's `id` (`ctx.actionHash`). It is published only if its terms keep the adapter's
rules (an auction of at least 30 seconds inside a lifetime of at most 30 days), its public
values match the terms, its proof verifies, the adapter's `validate` accepts it in the
current block, and no open intent spends one of its two nullifiers. The database enforces
that last rule. The answer is `{id, status: "open", expiresAt}`; the same intent again
gets the same answer.

The hub checks the public values and verifies the STARK proof natively before it asks the
adapter, so a forged proof costs its CPU and no RPC call. It is refused with 422
`{error: "invalid_intent", reason: "proof_invalid"}`. An intent with a `PoolProof`
object or signed cancellation terms is refused with 400 `unsupported_format` before any admission work.

Each pair (sold position to bought position) holds at most `limits.pairIntents`
open intents. The book values each intent's sold shares in dollars at the
oracle price (`previewRedeem`, then the position's `usd` feeds). If the sold
amount cannot be priced, it tries the final buy amount. An intent worth
less than `limits.minimumIntentUsd` is refused with 422
`{error: "intent_too_small", reason: "below_minimum", minimumUsd}`. The value an
intent needs doubles each time its pair gains `limits.pairDoublingIntents` open
intents; below it, the answer is `reason: "pair_busy"` with the current
`minimumUsd`. Filling one market with many small intents therefore costs ever
more value, while large orders still get in. A full pair answers 503
`{error: "service_at_capacity", reason: "pair_full"}`. When neither side can be priced,
the book treats the order as worth the configured minimum. A busy pair that
requires more will refuse it. Every twelve seconds the service
reads the adapter's `IntentFilled` logs since its last pass and closes each filled intent with
its fill (`transactionHash`, `credit`, `shares`, `commitment`), then closes open intents that
expired or whose nullifiers the pool has seen spent. `GET /relay/intents/{id}` carries the
`fill` of a filled intent. An intent closed as cancelled that a later log shows filled is
corrected. Reads are public and open to any origin; they share one read limit
with `/relay/health`, `/relay/checks` and GET /relay/rfq/makers:
300 a minute per client, and a client above 600 a minute is refused for an hour. The hub holds no funds and no keys for intents: it can decline to
publish and nothing else.

### Connect independent order hubs

Every relayer configured with an intent adapter already hosts a public order book. To follow
another book, add its HTTPS origin to `intentPeers` in the JSON file named by
`SEAL_RELAYER_CONFIG` and restart with `make run`. For example, on relayer A set

```json
{ "intentPeers": ["https://relay-b.example", "https://relay-c.example"] }
```

Add the property to your existing configuration. On B, list A so orders submitted at A also
reach B. Each link pulls in one direction. A third operator can follow B alone and receive
orders B learned from A. Choose multiple independently operated neighbors to keep a route open
when one disappears. Each operator supplies their own RPC, database and public address.
`intentPeers` defaults to an empty list. Up to eight origins are supported, with HTTP allowed
on loopback for local testing. A solver key and gas are needed only to fill orders.

Set `intentPublicUrl` to your own browser-reachable origin to let a neighbor list you. For
example, B sets `"intentPublicUrl": "https://relay-b.example"`. A lists B in `intentPeers`,
and B lists A to receive A's orders. A only advertises B after reading a valid page for A's
deployment from that exact origin. A removes B on a failed poll or after 90 seconds without
a fresh observation. A peer can keep following books without advertising an origin.

**More → Relayers** in the account app shows the primary hub and its advertised or configured
fallbacks. **Settings → Advanced → Relayer URL** selects the primary for this deployment.
The browser reads the primary's `GET /relay/info` on startup. Its optional `intentPeers`
field is an array of up to eight origins. The browser checks deployment identity and the
intent adapter before publishing to an advertised peer. The reverse proxy must preserve the
service's CORS headers on the info and intent routes.

The app sends a proved market or limit order to the primary. If the request times out, the
service fails, or the receipt identifies another order, it tries the same terms and
proof at the next hub. Input conflicts and invalid orders are shown immediately. A receipt
acknowledges storage at the answering hub. Other hubs pull and independently admit the order.
The browser retains the primary's directory for up to 24 hours to cover outages across reloads.
On a first visit during an outage, only deployment or user-configured fallback addresses are available.

To check the connection, publish at A and read the ID from
`https://relay-b.example/relay/intents/ORDER_ID`. Stop A and place another order from the same
browser. Check its ID at B. Start C with B as its only peer and verify it receives the same ID.
A solver attached to C can fill the order if its terms cover the solver's costs.

Peers poll the public book about every two seconds on an idle connection. Each keeps a cursor
per neighbor, restarts from the oldest open order and periodically rescans for missed orders.
Failed reads back off independently up to 30 seconds. Each page carries at most 16 orders,
with a response byte limit, two concurrent peer admission checks per process and background
RPC priority. An imported order must satisfy local proof, chain, expiry, conflict, price and
capacity checks before it is served to the next hop. An order this hub refuses is skipped on
that link for ten minutes, or one minute when the refusal was this hub's RPC, database or
capacity, so a neighbor's orders this hub cannot take (a higher `minimumIntentUsd`, a full
pair, orders already filled) do not cost RPC calls on every rescan. The `intent peer orders refused`
counter totals pages with new refusals. The existing book sweep follows fills
and cancellations onchain. A competing solver can spend gas on a losing transaction.

Only public market and limit orders use these links. Each peer can see their public terms,
proof and arrival time and can retain a copy. The user's entry hub can also see their
connection address. Peer polling carries no client IP, private RFQ messages, executor requests,
payment envelopes or backups. Those services have separate transports and settings.

### Plan for open peer discovery

1. **Bootstrap the first independent operators.** Deploy the directory-capable relayer and
   the UI. Configure reciprocal links across at least three independently operated hubs and
   ship one independent fallback in the deployment's existing `relayers` list. Run the
   first-visit outage check as well as the warm-browser check above.
2. **Allow a new operator to introduce a hub.** Currently an operator can run a node and
   follow any public book immediately. Appearance in a particular hub's directory requires
   that hub to follow the node. For automatic enrollment, add authenticated peer discovery
   between relayer processes. A practical next step is a libp2p identity per operator, multiple
   bootstrap peers, and signed, expiring announcements binding the peer ID, browser HTTPS
   origin, chain, pool and adapter. Verify origin control and reachability, bound discovery
   work per peer, and expire announcements after disconnects. Keep archive and private
   executor traffic on their existing transports. The browser can keep using the same HTTP
   directory as the mesh grows. See peer exchange in the
   [GossipSub specifications](https://github.com/libp2p/specs/tree/master/pubsub/gossipsub).
3. **Measure whether push gossip is needed.** The current pull protocol already forwards
   validated orders across multiple hops and repairs missed records. Measure publication to
   second-hub latency and time to recover after a partition. If those measurements require
   faster propagation, gossip order IDs on a deployment-specific topic, fetch missing orders
   from peers, and keep cursor-based repair. Deduplicate by the contract-derived order ID.
4. **Qualify retries and outages.** Disconnect the primary before admission and after storage
   but before its response. Confirm that the fallback receives identical proof bytes, that
   both hubs return the same order ID and that only one settlement occurs. Also test an
   incompatible deployment, a stale announcement and a partition that heals. Automatic POST
   retries depend on the order book's explicit idempotency for identical intents.
   [HTTP retry semantics, RFC 9110 §9.2.2](https://www.rfc-editor.org/rfc/rfc9110.html#section-9.2.2)

### Cancelling an intent

An intent is cancelled by spending one of its notes: any transaction of the owner's that spends
the sold note makes the intent unfillable, and nothing signs or pays for a cancellation. Then
`POST /relay/intents/cancel` with `{id}` (and the admission work header) closes it in the book
at once instead of at the next sweep:

- 200 `{id, status: "cancelled"}` when a nullifier is spent and no fill names the intent, or
  `{id, status: "filled", fill}` when the adapter filled it first.
- 200 `{id, status}` (and its `fill`) for an intent the book has already closed.
- 409 `{error: "intent_open", reason: "spend_a_note"}` while both nullifiers are unspent.
- 404 for an intent the book never listed; 503 `rpc_unavailable` when the chain cannot be read.

A cancellation with `{terms, deadline, signature}` is refused with 400 `unsupported_format`.

### Market swap quotes

`POST /relay/intents/quote` with `{sellPosition, buyPosition, sellShares}` (two different listed
positions and a decimal share count) answers what an intent should ask so that this relayer's
solver fills it within its first block:

```json
{
  "sellPosition": "0x…",
  "buyPosition": "0x…",
  "sellShares": "250000000",
  "sellAmount": "250000000",
  "buyAmount": "100000000000000000",
  "networkCost": "500000000000000",
  "feeBps": 10,
  "startAmount": "99400599400599400",
  "endAmount": "98901098901098901",
  "auctionStart": "1800000000",
  "auctionEnd": "1800000060",
  "expiresAt": "1800000300",
  "adapter": "0x…",
  "solver": "0x…",
  "block": 21000064
}
```

`sellAmount` is what the shares redeem for now, `buyAmount` the best route's output and
`networkCost` a fill's gas at the next base fee plus the tip, with a quarter of headroom and
`minGasMarginBps`, in the bought token. `startAmount` is what is left after the network cost and
the adapter's `feeBps`; `endAmount` is 50 basis points lower, reached after 60 seconds, and the
intent expires after five minutes. It needs a configured `intentAdapter` and `solver` and the
admission work header. It answers 400 for an invalid request, 503 `quote_unavailable` with a
`reason` (`nothing_redeemed`, `no_quoter`, `no_route`, `reference_prices_unavailable` on Ethereum
and Base without both prices), and 422 `quote_unavailable` with `reason: "below_network_cost"`,
`buyAmount` and `networkCost` when the swap would not pay for its fill.

## Private quotes

A relayer can host one maker, which answers takers on this relayer's routes and settles each
trade through the executor. The configuration's `rfq` section is `{"adapter": "0x…"}` (the run's
`RfqAdapter`, which `make run` binds), with optional `openTradesPerClient` (1) and `maxTrades`
(1,000 trade records kept); `SEAL_MAKER_CONFIG` in the private `.env` names the maker's own
configuration ([Run a Maker](../guides/MAKER.md)).

| Endpoint                            | Purpose                                                                                                                                                               |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /relay/rfq/makers`             | The hosted maker: its pairs, from the taker's side, and its size and time bounds.                                                                                     |
| `POST /relay/rfq/quote`             | A firm quote for `{sellPosition, buyPosition, sellShares, takerPrecommitment}`: both notes, the trade hash, its deadline and `validUntil`.                            |
| `POST /relay/rfq/accept`            | The taker's leg for a quote. The maker checks it and its price (the last look), then proves its own leg and settles the pair with `RfqAdapter.settle`. Answers `202`. |
| `GET /relay/rfq/trades/{tradeHash}` | `proving`, `settling`, `settled` (with the transaction and the maker's leg), `refused`, `failed` or `expired`, with a `reason`.                                       |

Quotes and acceptances need admission work. Without a hosted maker the routes answer `503`
`rfq_unavailable`; requests to publish listings or submit pairs directly return `410 unsupported_format`. The relayer sees each
request, the taker's leg and her network address; the chain sees that a pair settled through the
adapter, not the assets, the amounts or the parties. The executor pays each settlement's gas,
about 8.8 million, which the maker prices into its quotes. The routes and their answers are in
[the intent service's README](../../intent-service-rs/README.md#private-rfq).

### A maker on Sepolia

On Sepolia, `make run` also runs a maker for test USDC and test USDT, so the
[Private quotes](../guides/SWAP.md#private-quotes) tab has someone to trade with.
Nothing is set up by hand:

1. **Keys and wallet.** On its first start the service creates a `maker`
   directory beside the recovery journal, readable by its owner only: the
   Ethereum key that opens the wallet and deposits (`account.key`), the
   deployment `seal` reads (`deployment.json`), the `seal` wallet file
   (`wallet.json`) with a new account, and that account's 24 words
   (`recovery-words.txt`). The wallet's first sync reads the pool's events from
   its deployment block. It uses the relayer's RPC when that serves those
   events, and otherwise the first of the run's public RPCs that does.
2. **Inventory.** Send the registered test USDC and USDT to the executor.
   The maker targets 50,000 of each token in its idle positions. It checks the
   executor every 30 seconds until it starts quoting, then every 10 minutes.
   It leaves amounts below 100 tokens in place and funds its gas from the
   executor. A fresh 50,000-token deposit creates two 25,000-token notes.
   At startup the maker can consolidate the previous five notes before
   depositing the remainder. Keep its wallet, keys and recovery files.
3. **Quoting.** The built-in Sepolia maker quotes 1 to 50,000 test USDC or
   USDT at 1:1 in either direction. It charges no spread or network fee.
   The relayer sponsors settlement. For a sale from Aave, the maker prices
   the underlying amount returned by `previewRedeem`. The pair's optional
   `maxShares` accounts for the different scale of Aave shares. Payouts
   always use idle notes. A quote can reserve both notes, including the
   entire payout position, for up to 90 seconds. Another order on that
   side must wait if no two free notes cover it. Check available inventory
   after fills. Refills require more tokens in the executor.

`/relay/health` reports it under `maker`: `state` is `starting`,
`waiting_for_inventory`, `quoting`, `unavailable` (with the `stage` and
`reason`) or `off`, with the maker's `address` and the `inventory` its account
holds. While quoting it adds operational counts. The maker counts fills and
refusals without keeping an event history. Aggregate counts cover `maker account created`,
`maker waiting for inventory`, `maker_inventory_moved`,
`maker_inventory_deposited`, `maker_inventory_consolidated`, `maker starting` and `maker unavailable`.

Proving a trade takes `seal` about 370 MB. With less than 500 MB available the
maker does not start, and the relayer runs without it. A maker that cannot
start, or stops, never stops the relayer. `SEAL_TESTNET_MAKER=0` in the private
`.env` turns it off, and so does `SEAL_MAKER_CONFIG`, which runs your own maker
instead. No other network gets one: there an operator funds and configures a
maker as [Run a Maker](../guides/MAKER.md) describes.

## Solver

The service can also fill the intents its hub lists. With a `solver` section in
the service configuration, `make run` starts a reference solver that fills through a
[`SealRouteSolver`](../../seal-pool/packages/contracts/src/contracts/seal/routing/SealRouteSolver.sol)
contract. On Sepolia,
every start takes the section and the runtime pins from the selected run, so a
redeployed solver arrives with `git pull`.

For the default Ethereum filler, use a reviewed chain-1 run that pins both
`intentAdapter` and `routeSolver`. Set `SEAL_SOLVER_PRIVATE_KEY` for a separately
funded filler and `SEAL_SOLVER_PRIVATE_RPC_URL` for private transaction submission in
the relayer's private environment. Run `make run` and check for `solver_ready`.
The profile is applied in memory. Remove the endpoint and restart to turn it off.
Use either this profile or an explicit `solver` section. The profile inherits the
relayer's gas price cap, polls every four seconds and requires a 5% margin
over estimated gas. Like the default fillers in `make run-all`, it sets no
additional dollar minimum beyond the order book's policy. After five blocks a still-valid unmined
transaction can be broadcast publicly. The maker has its own [inventory and
spread settings](../guides/MAKER.md#ethereum-usdc-and-usdt).

`SealRouteSolver` is permissionless. It has no operator: anyone may call `fill`
with any key. What is left of each fill's sold and bought tokens is paid to the
caller in the same transaction, and the contract keeps nothing between fills.
The intent adapter still enforces each owner's floor.

```json
"solver": {
  "contract": "0x…",
  "swapRouter": "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
  "quoter": "0x61fFE014bA17989E743c5F6cB21bF9697530B21e",
  "via": [
    "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
    "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"
  ],
  "pollSeconds": 4,
  "maxFeePerGasWei": "30000000000",
  "minNotionalUsd": 10,
  "privateRpcUrl": "https://rpc.flashbots.net/fast",
  "publicFallbackBlocks": 5
}
```

| Key                    | Meaning                                                                                                                                                                                               |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `contract`             | The `SealRouteSolver`. Its `ADAPTER` must be the configured `intentAdapter`.                                                                                                                          |
| `swapRouter`           | A Uniswap V3 `SwapRouter02` (`exactInputSingle` without a deadline). The original `SwapRouter` has another ABI. Only `exactInputSingle` is called, so Sepolia's test router serves too.               |
| `quoter`               | Optional. A Uniswap V3 `QuoterV2` for `swapRouter`'s pools. With it, each fill is priced before it is simulated and each swap goes through whichever route of `feeTiers` pays most.                   |
| `feeTiers`             | Tiers the quoter compares, in hundredths of a basis point. Default `[100, 500, 3000, 10000]`: every Uniswap V3 tier. List only the tiers the venue has, such as `[500, 3000]` on Sepolia.             |
| `via`                  | Optional, with a `quoter`. Up to four tokens a swap may go through: two pools, each on its best tier, when that pays more than the direct pool or there is none. Usually WETH and USDC.               |
| `poolFee`              | The tier every swap uses when no `quoter` is set. Default `3000` (0.3%).                                                                                                                              |
| `pollSeconds`          | Seconds between passes over the book, 1 to 60.                                                                                                                                                        |
| `maxFeePerGasWei`      | No fill is sent while twice the base fee plus the tip is above this. It cannot exceed the service's `maxFeePerGasWei`.                                                                                |
| `minNotionalUsd`       | No intent buying less than this many US dollars is filled, where the bought token has a price. Default `10`.                                                                                          |
| `minGasMarginBps`      | Extra surplus that a fill must earn over estimated network cost, in basis points of that cost. Default `0`; use `1000` to require 110% coverage. A positive setting requires both prices.             |
| `privateRpcUrl`        | Required on Ethereum. An HTTPS endpoint that keeps transactions out of the public mempool, such as Flashbots Protect (`https://rpc.flashbots.net/fast`) or MEV Blocker (`https://rpc.mevblocker.io`). |
| `publicFallbackBlocks` | Blocks a privately sent fill may stay unmined before the same signed transaction is also broadcast publicly, 1 to 100. Default `5`, about a minute on Ethereum.                                       |

On Sepolia `make run` takes the contracts, `swapRouter`, `poolFee`, `pollSeconds`
and `maxFeePerGasWei` from the selected run, and `quoter`, `feeTiers` and `via`
unless the operator set their own. It keeps the operator's `minNotionalUsd`,
`privateRpcUrl` and `publicFallbackBlocks`. The committed run fills through the
test markets: their router, their factory as the quoter (it answers QuoterV2's
`quoteExactInputSingle`), their two tiers `[500, 3000]`, and the test WETH and
USDC as route tokens. Mainnet and Base differ only in these addresses:
Uniswap's SwapRouter02 and QuoterV2, every tier, and the chain's WETH and USDC.

**The filler key.** The key that signs fills is `SEAL_SOLVER_PRIVATE_KEY` in the
private `.env`, next to the other keys. It is the solver's whole identity. It
must not be the executor's key: the relayer signs the executor's nonces from its
journal, and a second sender would invalidate them. On Sepolia, `make run`
creates this key once and saves it in the private `.env`, like the executor's,
and logs `solver key created`. On other chains, add the key
yourself.

Without a key the service logs `solver_off` and runs without filling. A solver
that cannot start, because its key is the executor's, its contract serves
another intent adapter or the RPC does not answer, leaves the relayer running and
reports `solver_off`. `pauseSigning` also stops the solver.
`seal-intent-service solver` runs the solver alone, reading the book from
`SEAL_DATABASE_URL`, the database `run` uses, for a deployment that keeps this key
out of the `run` process.

On each pass the solver plans each open intent's fill, oldest first. What the
fill must pay comes from the adapter's `owed`, so it includes whatever protocol
fee the chain charges at the time; the solver never assumes one.

For Ethereum ERC-20 pairs, the wallet and filler share
[`config/intent-routing.ethereum.json`](../../config/intent-routing.ethereum.json).
They read Uniswap V3 QuoterV2 and eligible Curve pools at one block through
Multicall3. A Curve runtime hash mismatch excludes that pool. The default V3
search compares four fee tiers and paths through WETH, USDC or USDT. It tries
even splits over routes without shared pools, then requotes the best pair at
10% intervals. These are bounded candidates. Other paths or allocations may
pay more. Quotes can change between the wallet preview and inclusion.

The filler simulates up to one leading V3 route, Curve route and split per
intent, then compares the amounts left after simulated gas costs. It builds
the swap calls locally. V3 uses a packed `exactInput` path. Curve uses the
configured coin indices and `exchange`. Each leg receives an allowance for
its exact input and a proportional share of the combined output floor.
A failed batch leaves other complete quotes usable. With no usable batch,
the solver can still query individual V3 pools. Native ETH, custom routers
and Sepolia keep the existing single-route flow.

An intent
between two positions on the same token needs no swap. A fill may take up to 9
million gas: the transact proof's verification, the pool's withdrawal and deposit,
and a two-pool swap with an unwrap. An intent fill with real proofs measures about
4.7 million on an Anvil fork ([specification §4.7](../hash-based/SPEC.md#4-7-gas-with-the-real-verifier)). Each fill is simulated on
its own and kept only when **what it leaves the solver pays for its gas**: the
fill's estimated gas at the next base fee plus the tip (and, on Base, its L1 data
fee), converted to the bought token through the ETH/USD feed in `nativeUsd` and
the bought token's `usd` feeds (ETH's for a `nativeWrapped` asset). The combined swap floor covers the auction payment, estimated gas
and any configured `minGasMarginBps` allowance. A swap below the floor reverts.
A reverted transaction still costs gas. A fill short of its floor is tried
again on the next pass, which is how a Dutch auction is picked up once it has
decayed far enough to pay for its gas. An intent buying less than
`minNotionalUsd` is left alone.

On Ethereum (chain 1) and Base (8453) nothing is filled without both prices: the
summary counts `solver_fill_skipped` with reason `unpriced`. On other
chains, such as Sepolia and local test chains without feeds, an unpriced fill's
floor is what the auction pulls, with no gas allowance. On Sepolia in `test-subsidy` mode the
market swap quote (`POST /relay/intents/quote`) still charges a fill's network cost as mainnet
would: 5 million gas at Ethereum mainnet's gas price, converted at the test-token reference
prices ([Sepolia fees at the Ethereum mainnet gas price](#sepolia-fees-at-the-ethereum-mainnet-gas-price)).

The `solver_fill_skipped` counter increases when an order first waits or
its reason changes. Reasons include `terms` (it no longer checks or expires too soon),
`position`, `redeem` or `owed` (the pool or adapter refuses to price it),
`notional` (below `minNotionalUsd`), `no_route` (no pool of `feeTiers`, direct or
through `via`, quotes the pair at its size), `below_auction` (the market returns
less than the auction asks now), `reverts` (simulation reverted),
`gas` (it needs more than the 9 million gas a fill may take) or `gas_cost` (what
it leaves would not pay for its gas). While gas is above the solver's
`maxFeePerGasWei` nothing is filled, and `solver_waiting` says so once with reason
`gas_price_limit`.

Each transaction fills one intent: the oldest that pays, simulated exactly as it is sent.
Right before sending, the solver checks at the newest block that neither of the intent's
nullifiers is spent. An intent whose fill reverts, or cannot be sent, is set aside for 30
seconds, longer each time it happens again. The solver then waits for that transaction
before sending another; a mined fill closes the intent in the book with its `IntentFilled`
log. The service counts `solver_fill_sent`, `solver_fill_confirmed`,
`solver_fill_reverted` and `solver_waiting`. For RPC failures the metrics
endpoint gives aggregate error counts by method.

**ETH.** A position's token is the low 160 bits of its id, so an Aave position pays out its
underlying token. Selling ETH, the swap step carries the ETH as its value; buying ETH, the
router swaps to itself and unwraps to the solver contract, which pays the adapter what the
intent is owed. ETH to WETH and back is the pool's `weth()` deposit or withdrawal, with no swap.

**Private submission.** With `privateRpcUrl`, fills and sweeps are sent only to
that endpoint, so searchers in the public mempool never see them. A fill still
unmined `publicFallbackBlocks` after it was sent is broadcast publicly as well
(`solver_public_fallback`): the same signed transaction, so it can be mined only
once. An endpoint that refuses a transaction or does not answer is passed over at
once (`solver_private_submission_failed`), and the transaction goes public; its
floor still bounds what anyone can take. Flashbots Protect and MEV Blocker serve
Ethereum; on Base, set `privateRpcUrl` only to an endpoint that serves Base.

**Funding.** The filler address pays the gas of each fill. On Sepolia the service keeps it funded from the executor: when it starts,
and every five minutes after, a filler holding less than 0.005 ETH is brought to
0.015 ETH. The top-up is an ordinary executor transaction, signed by the same
queue as relayed actions at the next nonce and saved to the journal before it is
broadcast. Its gas limit is estimated, because sending to a new account creates
it. The log reports `solver_funded`, `solver_funding_failed` (mined but reverted)
or `solver_funding_unconfirmed`. It is skipped, with `solver_funding_skipped` and
a reason said once, when the executor would keep less than 0.02 ETH, when gas is
above the service's `maxFeePerGasWei`, or when a budget is spent. While another
executor transaction is unmined it waits fifteen seconds and tries again. Funding
never blocks startup. On mainnet, a [treasury](#self-funding-on-mainnet) keeps the
filler funded with its own amounts; on other chains, fund the filler address
yourself.

The solver contract needs no tokens, for either kind of fill: the adapter pays it
the sold tokens before it has to pay anything. Do not send it tokens or give it
approvals. Anything left in it can be taken by the next caller.

**What still limits spending.** A priced fill never sends a transaction whose
expected gas exceeds its surplus, but a fill that reverts onchain (another solver
was first) still pays its gas, unless it went through a private endpoint that
leaves reverting transactions out, as Flashbots Protect does. `maxFeePerGasWei` and the filler's ETH
balance remain the outer limits, so keep both modest.

**The spread.** What a fill leaves over is paid to the filler address in the same
transaction, in the bought and sold tokens. There is nothing to collect later. With
a treasury, those tokens are swept to the executor and converted to ETH when it
runs low.

## Self-funding on mainnet

### Automatic gas funding with three workers

The [three-network launcher](../../intent-service-rs/SETUP.md#run-ethereum-base-and-sepolia-together)
applies the following policy in memory on Ethereum and Base when the operator has
omitted `treasury`. Leave it absent to use the defaults below. An explicit
`treasury` section, even `{}`, selects the separate inventory policy described next.

| Network | Executor floor → target | Solver floor → target | Fee-claim gas limit | Minimum swap | Minimum fee claim |
| --- | --- | --- | --- | --- | --- |
| Ethereum | $30 → $50 | $5 → $12 | $12 | $3 | $8 |
| Base | $8 → $15 | $1 → $3 | $3 | $1 | $1 |

Fund the executors with ETH first. They need gas to relay, approve and swap.
At the current oracle price, the combined targets and claim allowances total $95.
These are refill targets. ETH price changes, incoming transfers and earned balances
can take the wallets above that amount. The service does not sell excess ETH.

Every minute the treasury checks its gas balance. When the executor falls below its
floor, or cannot refill a low solver while preserving that floor, the treasury tries
to claim eligible fee notes and convert earned tokens up to the executor target.
It prefers WETH, then USDC. The solver receives ETH from the executor once the
executor can cover its own floor. Small or uneconomic amounts wait for a later pass.

A claim of many notes runs one transaction at a time. The reserve is funded for the next
transaction only, so the fee-claim gas limit applies to each and not to the whole claim.
A position that cannot be claimed does not hold back the others. If the relayer stops
between a withdrawal and its credit, a later pass finds the payout in the pool's events
once it is final and credits it once. That check reads `fee-account/open-claims.json`
beside the journal, so keep the two together. An approval left by a failed swap is used
by the next one when it covers at least the minimum swap.

The executor journal credits confirmed public fees and payments from fee-note
withdrawals. Token balances unrelated to those credits and the solver's trading
inventory remain untouched. Each chain uses its own Uniswap V3 router, quoter,
WETH and token paths. The treasury checks prices, gas, slippage and its daily budget
before approving the exact inputs. It unwraps the proceeds to ETH in the swap.
A pending swap reserves its inputs across restarts. Only a confirmed revert restores
the credit. Keep the recovery journal with its original keys and deployment.

### Operator-selected inventory policy

The fee-note claim uses `seal fees claim`. Production settlement still needs to be
verified on the selected live deployment.

On Ethereum and Base a `treasury` section gives the operator control of gas funding. The
operator funds one hot **reserve key** with ETH. The executor keeps the fees it
earns, in tokens, while it holds enough ETH. When it runs low, the service turns
them into ETH on Uniswap V3 in one transaction: token fees, what the solver's
fills left the filler, and private fee notes. If that is not enough, the reserve
tops it up. The service also keeps the solver's filler funded. Sepolia keeps
its own funding and rejects this section. Ethereum and Base each use their own
router and feed defaults. The local Ethereum forks (31337, 31338) use Ethereum's
defaults. The service needs the ETH/USD feed in `nativeUsd` and sends nothing
in `simulate` mode or with `pauseSigning`.

```json
"treasury": {}
```

enables each chain's defaults. The following examples use Ethereum. Add `"cold": "0x…"`, the operator's cold wallet,
to send earnings there instead of letting them pile up in the executor (see
[key separation](#key-separation)). A full section, with the defaults (`poolFromBlock` has none: set it to the pool's deployment block):

```json
"treasury": {
  "router": "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
  "quoter": "0x61fFE014bA17989E743c5F6cB21bF9697530B21e",
  "weth": "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
  "tokens": {
    "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48": {
      "symbol": "USDC", "decimals": 6,
      "usd": [{ "address": "0x8fFfFfd4AfB6115b954Bd326cbe7B4BA576818f6", "decimals": 8, "maxAgeSeconds": 91080 }],
      "path": [{ "fee": 500, "token": "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2" }]
    },
    "0x6B175474E89094C44Da98b954EedeAC495271d0F": {
      "symbol": "DAI", "decimals": 18,
      "usd": [{ "address": "0xAed0c38402a5d19df6E4c03F4E2DceD6e29c1ee9", "decimals": 8, "maxAgeSeconds": 3960 }],
      "path": [
        { "fee": 100, "token": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" },
        { "fee": 500, "token": "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2" }
      ]
    }
  },
  "executor": { "floorWei": "150000000000000000", "targetWei": "400000000000000000" },
  "filler": { "floorWei": "20000000000000000", "targetWei": "60000000000000000" },
  "minSwapUsd": 20,
  "minBatchUsd": 15,
  "maxSwapUsd": 50000,
  "maxSlippageBps": 50,
  "maxOracleDeviationBps": 150,
  "maxFeePerGasWei": "15000000000",
  "maxBudgetShareBps": 5000,
  "claimFeeNotes": false,
  "minClaimUsd": 100,
  "claimIntervalHours": 24,
  "poolFromBlock": 21000000,
  "pollSeconds": 600
}
```

The default `tokens` are USDC and USDT (0.05% pools to WETH), DAI (0.01% to USDC,
then 0.05% to WETH), WBTC (0.3%) and wstETH (0.01%), each valued with the Chainlink
feeds in `config/relay-oracles.ethereum.json`. A `tokens` map replaces the whole
default list. A path ends at WETH through 0.01%, 0.05%, 0.3% or 1% pools. On
mainnet the router and quoter must be Uniswap's SwapRouter02 and QuoterV2.

**The reserve key.** `SEAL_RESERVE_PRIVATE_KEY` in the private `.env`. When the
configuration has a treasury and the `.env` has no reserve key, `make run` creates
one, saves it in the `.env` (mode 600) and logs `reserve key created` with its
address. `seal-intent-service keys` also writes one. The service refuses to start
if it is the executor's or the filler's key. It signs plain ETH transfers to the
configured executor from its own nonces, and the code can express no other
destination; it sends nothing to an executor that has code. It also sends and pays
for fee-note claims, whose withdrawals pay the executor. Send ETH to the reserve
address; it is the only funding the service needs. `treasury_ready` names it at
startup, every `treasury_pass` line reports the reserve, executor and filler
balances and whether the executor is low, and `/relay/health` has a `treasury`
block with the reserve's address and balance, the tokens waiting on the executor
and the filler, the value of unclaimed fee notes and the last action.

**A pass.** Every `pollSeconds`, and five seconds after a pass that did something,
the service reads balances, prices and quotes. While the executor holds at least
`executor.floorWei`, the only thing it does is keep the filler funded: below
`filler.floorWei` it is brought to `filler.targetWei`, as long as the executor
keeps its floor. Tokens accumulate on the executor, and fee notes wait safely in
the pool. Once the executor is below its floor, the steps run in this order, each
waiting for its receipt:

1. Reserve to executor first, only if the executor cannot pay for the batch's gas.
2. Filler to executor: each token worth at least `minSwapUsd`, sent by the solver
   from the filler between fills, to the executor only.
3. The fee-note claim, below, when `claimFeeNotes` is set.
4. The batch. The service reads the executor's tokens again and builds one
   SwapRouter02 `multicall`: an `exactInput` to the router for every token it holds
   whose quote passes the oracle check, however small, a `pull` of the executor's
   WETH, and one `unwrapWETH9` of all of it to the executor, for at least the sum
   of every leg's minimum and the pulled WETH. A token the router has no allowance
   for is first approved once, without limit, in a transaction of its own. The
   router only ever moves tokens from its caller, which is the executor's own call,
   and the service approves nothing unless the router's code is SwapRouter02's.
   The batch is sent only when everything in it is worth more than `minBatchUsd`
   (`below_min_batch` otherwise).
5. Reserve to executor, if it is still below its floor: up to
   `executor.targetWei`. An empty reserve logs `reserve_empty`.

A step that fails or is not mined in three minutes is logged, and the pass goes on
to the next, so a batch that cannot be sent still leaves the top-up. Nothing is
saved: the next pass plans again from what the chain shows, so a dropped
transaction is simply redone. Executor transactions go through the relayer's
engine like any other, at its next nonce and committed to its journal first.

**Limits.** A token is left out of the batch (`treasury_swap_skipped` with
`oracle_deviation`) when Uniswap's QuoterV2 quotes more than
`maxOracleDeviationBps` (1.5%) below what the Chainlink feeds say it is worth,
which stops a manipulated or drained pool and a stale feed alike; the rest of the
batch goes ahead. Each leg must return at least its quote less `maxSlippageBps`
(0.5%). A balance worth more than `maxSwapUsd` becomes several legs of the same
batch, up to four, each with its own minimum. No batch is sent while twice the
base fee plus the tip is above `maxFeePerGasWei` (`gas_price`), unless the executor
is below half its floor. The executor's approvals and batches run only while its
engine has no transaction of its own unresolved, and only while today's spending
is below `maxBudgetShareBps` (50%) of `dailyBudgetWei`, so users keep at least half
of the daily budget. The reserve top-up waits on neither: it is what keeps the
executor running.

**Fee notes.** A relayed transfer or consolidation pays the service a note owned by
`SEAL_FEE_SPEND_KEY`. Each confirmed one is kept in the journal and `fee-notes.jsonl` beside
it (mode 600), and `export-fees` reads both. `/relay/health`
values the notes the pool has not seen spent. With
`claimFeeNotes: true` and the pool's deployment block in `poolFromBlock`, when the
executor is low and a position's unclaimed notes are worth at least `minClaimUsd`,
at most every `claimIntervalHours`, the service runs the `seal` command line
wallet as a separate program:

```sh
seal --raw-keys payment import --role fee fee-notes.json
seal --raw-keys fees claim --recipient <executor> --dry-run
seal --raw-keys fees claim --recipient <executor> --position <position id>
```

The dry run, hourly, values the unclaimed notes for `/relay/health`.

It combines more than two notes eight at a time, then withdraws each position to
the executor with no fee; the reserve key sends and pays. The withdrawn tokens go
into the same pass's batch. Claims batch each asset, so they do not mirror
individual transfers. Proving stays in `seal`, run as its own program; the service
passes it only the RPC, the fee keys and the reserve key.
`make run` builds it (`make seal-cli` builds it alone); set `SEAL_CLI` to use
another binary. The fee account's own state is in `fee-account/` beside the journal. A
failed import or claim increments `fee_notes_claim_failed` and is tried
again ten minutes later, the next time the executor is low.
A host with less than 800 MB of memory available skips the claim, with the
reason `low_memory`; see [Hardware](#hardware).

**Logs.** `treasury_ready`, `treasury_pass` (steps run, balances and whether the
executor is low), `reserve_topped_up`, `reserve_empty`, `solver_funded`,
`filler_sweep_sent`, `filler_swept`, `treasury_approved`, `treasury_swap_sent`
and `treasury_swap_confirmed` (one each per batch, with its legs, the ETH received,
the Chainlink value and the gas used), `treasury_unwrapped` (the WETH a batch
pulled), `treasury_swap_skipped` with a reason (said once until it changes),
`fee_notes_claimed`, `fee_notes_claim_failed` and `fee_notes_claim_skipped`.

**Treasury rehearsal.** The general relayer fork test covers the relay path.
Before enabling automatic treasury operations, rehearse them separately on a fork.
Check that the service leaves a funded executor alone. With a low executor balance,
verify fee-note claims, the swap receipts, the reserve top-up and the idle pass
that follows. Compare the resulting executor and reserve balances with the journal.
