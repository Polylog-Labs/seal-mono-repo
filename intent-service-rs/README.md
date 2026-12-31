# SEAL ZK Intent Service

Rust service for the execution of intents authorized by users. An intent contains an operation, its authorized execution terms, an accepted fee quote, and the proof or signature required for that operation. The executor is the service account that signs the corresponding blockchain transaction and pays gas.

Users generate proofs locally. The service validates the request, simulates the exact contract call, and submits it when its execution policy permits. Contracts verify the proof or signature and enforce the authorized terms. Receipt of an intent does not mean that its transaction has executed. Signature-only operations do not require a ZK proof.

A small execution fee to cover gas applies. Review the current quote before submitting your intent for execution.

## What the service does

The service relays for the hash-based pool, `SealPool` (docs/hash-based/SPEC.md), named by the
deployment's `sealPool` section. Its wire contract is
[scripts/tests/fixtures/relayer-wire/hash-based/types.ts](../scripts/tests/fixtures/relayer-wire/hash-based/types.ts).

| Function            | Detail |
| ------------------- | ------ |
| Relayed actions     | `withdraw`, `transfer` and `consolidate` (`/relay/quote`, `/relay/submit`, `/relay/status/{id}`). A submission is one sealed frame of 96 KiB (one transact) or 192 KiB (a consolidation and the transact that pays its fee). The service checks each STARK proof natively, binds its context (`relayer`, `fee`, `expiry`, `actionHash = 0`) and scope to the quote, simulates it and sends it. Every direct transaction carries one proof: no `multicall`. A consolidation's transact goes first, the consolidation once that is included and succeeded, without waiting for its confirmations (on Ethereum, finality comes after the 600-second deadline the two share). Transfers and withdrawals may also take the [batch route](#batch-route). |
| Fee notes           | A `transfer` or `consolidate` pays the relayer in output 2: the service checks `cmOut[2] = noteCommitment(feePosition, fee, pre)` against the quote's fee note, itself, never by `eth_call`. `pre` is a fresh precommitment of `SEAL_FEE_SPEND_KEY` (8 KoalaBear elements) for each quote. Each fee note the pool records is kept in the fee ledger beside the journal; `seal-intent-service export-fees PATH` writes them for `seal --raw-keys payment import --role fee`. A `withdraw` pays its fee publicly, out of `publicOut`. |
| Fees                | Kept hot (`src/domain/fee_grid.rs`): at every new block a background task reads the head, its next base fee and tip, and the gas price fees are quoted at (Ethereum mainnet's on a Sepolia test-subsidy relayer), and makes again every price asked in the last 10 minutes (an operation, fee position, `newRoot`, route and tier). A quote request reads no gas price; for a price already made it calls nothing and only issues its own quote of it: a fresh id and fee note, its deadline, its signature. A price is at most one block old, as `networkCost.blockNumber` says; when the background read fails, a request reads a snapshot older than 30 s again itself. |
| Submitter           | Chain-1 direct spends use a private RPC, with authenticated bundle submission above the size threshold. A loopback chain-1 Anvil rehearsal keeps its signed transactions on the local RPC. Other chains use their configured submitter. [Submission policy](#ethereum-transaction-submission) |
| Roots               | A proof names the newest committed root when it holds its notes, else the pool's current root; that quote is asked with `newRoot` and its one fee prices the root's commit. The relayer sends `commitRoot` first and signs the spend once the pool knows the root, so no spend it signs commits inline. No keeper, no timer; the only root transactions of the relayer's own commit the roots of `newRoot` sends and batch slots, within `rootCommitBudgetWei`. A root neither committed nor current is refused as `simulation_failed` / `UnknownRoot`, and the client proves again; after a commit loses that race, the notes wait an hour before another `newRoot` send. |
| Memo store          | Keeps each action's 1,502-byte memo by its `memoHash` (`GET`/`PUT /memos/{memoHash}`, `GET /memos/feed`), served to anyone. A memo the service carried in a submission is kept once its transaction is mined; an uploaded one once a mined event binds its hash, provisionally before that, within a per-client count and a shared room that drops the oldest upload. A provisional memo is deleted only once the pool history has read the finalized blocks of its hour, so a restart deletes none whose event is still to be indexed. |
| Pool history        | Keeps up to 250,000 finalized `SealPool` logs and serves them at `/history/logs`, so an app on a new device need not read them from its RPC. The first block is the deployment's; Ethereum and Base refuse to start without it. Past the cap the pages stop, complete, and the history reads on for memo hashes only. |
| Status              | `GET /relay/health` reports the head, executor, deferred work and the last day's outcomes; `GET /relay/checks` checks the mirrors and any sites set in `SEAL_STATUS_SITES` (none by default). |
| Setup and operation | `init`, `setup`, `run` and an owned PostgreSQL cluster: one process serves the API and executes. |

See [the operator guide](../docs/operations/SIMPLE_RELAYER.md) for the endpoints and their limits.

### Margin sponsorship

On Ethereum or Base, prepare the service from a [verified wallet configuration](../scripts/deploy/README.md#optional-margin-and-looped-yield) with one active margin generation. The launcher includes its code hashes and sets `marginSponsor`. The routes are unavailable without a configured sponsor and direct executor, in simulation mode or while signing is paused.

- `POST /relay/margin/quote` receives the USDC payer, opening digest, byte size and estimated gas. The signed quote lasts 120 seconds and includes the network estimate in wei and USDC and the total USDC charge with a 10% markup rounded up. Base includes L1 data and operator charges.
- `POST /relay/margin` receives the quote, opening bytes and USDC authorization. The service verifies the quote, simulates the complete call, checks its cost and applies the direct executor's spend limits. The wallet must review a new quote if the signed amount no longer covers the transaction. A successful opening and the exact USDC payment settle together. The wallet pays for approvals and closes separately in ETH.

The payer, executor and position are public, including for a SEAL withdrawal. The service never receives the controller key. See the [contract flow](../seal-pool/packages/contracts/src/contracts/margin/README.md#fees-and-sponsorship).

### Settings the service refuses

The service validates its SealPool deployment identity and accepts budgets for `withdraw`, `transfer` and `consolidate`. Unknown configuration fields fail validation.

On Sepolia, `make run` follows the selected run, which must have a `sealPool` section (a
hash-based deployment, as `deployLocalSealPool` records it): a configuration saved for another
pool is moved to the run's pool with the same executor, keys, policy and limits, settings this
release refuses are dropped (`retired settings removed`), and the old pool's journal is archived.
Elsewhere an executor stays bound to its pool, and `make run` refuses a
deployment whose pool, positions or runtime pins differ from the saved configuration.

For an installed worker, keep the existing `.env` and run `make run` after
pulling the checkout. Sepolia test-subsidy mode sponsors gas by default, including
with plain `make run`, and skips the fee check at signing within the
per-transaction, balance and daily caps. It raises gas envelopes to Sepolia
floors: 9 million for transfer and withdraw and 18.5 million for consolidate (a
transact and a consolidation). These bound
admission and signing; Sepolia
quotes price them too (see [Pricing and limits](../docs/operations/SIMPLE_RELAYER.md#pricing-and-limits-defaults-and-overrides)), and execution uses the simulated
gas plus headroom within the envelope.
Larger configured envelopes are retained. Mainnet policy is unchanged.
Startup verifies the selected deployment and safely updates its bindings while
preserving the executor, nonce, daily budget and private environment. No new
wallet or setup is required. See [restart and recovery details](SETUP.md).
`make reset` shows, and with `INTENT_RESET_FLAGS=--execute` drops, all account and note data
([Reset a relayer](SETUP.md#reset-a-relayer)).

For a first installation only, set a dedicated PostgreSQL owner URL privately, then:

```sh
read -r -s -p 'Database URL: ' SEAL_DATABASE_URL; printf '\n'
export SEAL_DATABASE_URL
export SEAL_RELAYER_ORIGIN=https://intent.sealpool.app
export SEAL_TESTNET_RUN=/absolute/path/to/verified-sepolia-run
make setup INTENT_SETUP_FLAGS=--execute
unset SEAL_DATABASE_URL
make run
```

`make init` and `make run` use the checkout's committed Sepolia run
(`config/sepolia` with its `sealPool`
section); `SEAL_TESTNET_RUN` selects another, as
[the Sepolia plan](../docs/operations/SEPOLIA_SANDBOX.md) describes. `make setup` generates
keys once, completes a private environment previously created with the CLI `keys`
command, verifies the deployed contract pins and RPC, and prepares encrypted
delivery and deferred-intent schemas. Rerunning it preserves existing keys,
execution limits and recovery journal. On a changed Sepolia deployment, `make run` moves the executor to the new pool (see [Settings the service refuses](#settings-the-service-refuses)). `--execute` explicitly enables Sepolia `test-subsidy` signing only
after the checks pass; omit it to retain simulation for a new instance.

Use a dedicated schema owner for the database: it must create and own
`seal_delivery` and `seal_deferred`. Setup reports database connection and schema-permission failures without printing credentials. Neon
pooled URLs are accepted unchanged; transaction-local migration/write timeouts
are used instead of unsupported pooled startup options. Direct connections retain
startup timeout settings.

For a private environment outside the checkout, pass the same path to both:

```sh
make setup INTENT_ENV_FILE=/absolute/private/.env INTENT_SETUP_FLAGS=--execute
make run INTENT_ENV_FILE=/absolute/private/.env
```

Stop a systemd-managed instance before running a foreground process. On an
already-installed VPS, use `systemctl restart seal-intent-service` instead of
starting a second executor. See [SETUP.md](SETUP.md) for host installation.
For a planned change or rollback, [check the stopped executor](SETUP.md#rehearse-an-executor-change)
with `--env PRIVATE_ENV_FILE check-handover` before activating another signer.

The recommended HTTPS origin is `https://intent.sealpool.app`. Configure its DNS, certificate and reverse proxy before setting `SEAL_RELAYER_ORIGIN` and the frontend's `relayerUrl`.

The package and primary executable are named `seal-intent-service`. Use `intent-service-rs/` for source and build commands. Keep one running executor per identity and preserve its encrypted recovery journal. Read the [journal upgrade and recovery steps](../docs/operations/SIMPLE_RELAYER.md#upgrade-and-recover-the-signing-journal) before switching binaries. The first successful save writes the new format.

## Run from this directory

To run Ethereum, Base and Sepolia concurrently, follow the
[three-network setup](SETUP.md#run-ethereum-base-and-sepolia-together).
Run `make check-all` to check the three configurations locally and `make run-all`
to start them. A fresh checkout needs only `SEAL_MAINNET_EXECUTOR_PRIVATE_KEY`
and `SEAL_MAINNET_SOLVER_PRIVATE_KEY` in the private repository `.env`.
Use distinct keys for the two roles. Both chains use the same pair. Starting a
new installation enables profitable mainnet signing. Existing unused wallets
with different generated keys remain intact. Set `INTENT_NETWORKS_DIR` for a
custom location. [Per-chain accounts](SETUP.md#mainnet-signer-keys-in-the-repository-env)
are also supported.
With the three workers stopped, [`make simplify-env`](SETUP.md#short-network-files)
separates the settings you edit from each worker's private keys and database credentials.
With no directory selected, `make run` starts one network.

```sh
cd intent-service-rs
make run
```

`make start` is an alias. The package Makefile builds the current checkout and
uses the repository-root `.env` by default. For a different private environment,
pass `INTENT_ENV_FILE=/absolute/private/.env`. Machine-specific launcher settings
can be stored in the ignored `intent-service-rs/.runtime.mk` file; both root
and service-directory launchers honor its `INTENT_ENV_FILE` setting, which is
preserved by Git pulls. `make run` ignores an `INTENT_RUNNER` setting.
Started as root for a private environment that another account owns, it runs
the service as that account.
Run inside tmux and detach with Ctrl+B, then D. Stop with Ctrl+C before
restarting. The first Ctrl+C stops the service within a few seconds; a second
exits at once.

Deferred intents remain in the database while gas coverage, pricing or RPC
availability prevents execution. The service scans its database on startup
and every 20 minutes for deferred intents belonging to its chain, pool and
executor. It authenticates and simulates each recovered intent again before
execution, using the existing nonce journal and spending limits. Local journal
retries continue every 15 seconds, and every new block re-evaluates the deferred
intents a block can clear, soonest deadline first. Temporary database or RPC
failures retry automatically; no browser resubmission is needed. The RPC client,
its shared rate limit (`SEAL_RPC_RATE`), retries and `/relay/metrics` are
described in [RPC budget and metrics](../docs/operations/SIMPLE_RELAYER.md#rpc-budget-and-metrics).

The service removes deferred intents when their deadline expires or a contract
simulation rejects them, and releases their reserved inputs so a fresh submission
can proceed. Recovery preserves newer local work and never reopens a completed
or superseded journal entry. Logs report database scan progress and retry reasons.

A new validated intent using the same inputs replaces
an older **unsigned** intent atomically. The older request reports `superseded`
and cannot execute on retry or restart. Invalid requests cannot replace saved
work. Remote deferred copies must be deleted before replacement is committed.
An already signed intent instead returns `inputs_reserved` for the new request;
resume the earlier intent to follow its execution. `submission_conflict` means
the same quote ID was reused with different request bytes; retry its saved bytes.

The executor reconciles saved transactions before accepting new work. A nonce
consumed on the canonical finalized chain releases its input and gas reservations
even when the RPC cannot return a receipt. All signed candidates remain saved for
late receipt checks; this is not reported as successful execution. Wallet logs
include `latestNonce`, `pendingNonce`, `nextNonce`, and `unresolvedSigned` to
distinguish a pending transaction from a local reservation or funding issue.

If the chain is waiting for a nonce below `nextNonce` and no saved transaction
owns that slot, the service repairs it with a zero-value, empty-data
transfer to its own executor. It persists the exact repair bytes and gas budget
before broadcast, confirms one slot before repairing the next, and preserves all
saved intent transactions. Repairs respect signing pauses, fee and spending
caps, outstanding gas reservations, and unknown pending transactions. A saved
intent is simulated again when its nonce becomes executable; an expired or
rejected intent follows cancellation recovery instead. Startup logs identify
saved transaction nonces, and wallet logs include an active `repairNonce`.

For an already signed transaction, rejection stops rebroadcasting. The encrypted
journal retains its exact bytes, nonce and gas reservation for receipt checks:
a transaction sent before rejection may still appear on-chain. A canonical
receipt takes precedence over the service's rejection status. The UI keeps this
reconciliation record without displaying an unconfirmed rejected hash as a
pending transaction.

## Private RFQ

The three-network launcher disables RFQ on Ethereum and Base. The following
applies to a configured maker on Sepolia or a separate single-network service.

A taker and a maker trade privately through `RfqAdapter`: each proves one transact that pays the
other a note, both bound to one trade hash (`seal-pool/packages/sdk/src/stark/rfq.ts`;
`src/domain/rfq.rs` matches it). The relayer hosts the maker itself and answers takers over
HTTP; there is no mailbox, listing or signature. The configuration's `rfq` section is
`{"adapter": "0x…", "openTradesPerClient": 1, "maxTrades": 1000}`; `make run` binds `adapter` to
the run's `sealPool.rfqAdapter`.

| Endpoint | Behaviour |
| --- | --- |
| `GET /relay/rfq/makers` | `{makers: [{id, pairs: [{sellPosition, buyPosition}], minShares, maxShares, quoteSeconds, deadlineSeconds}]}`, pairs from the taker's side. |
| `POST /relay/rfq/quote` `{sellPosition, buyPosition, sellShares, takerPrecommitment}` | A firm quote: `{quoteId, maker, adapter, chainId, sellPosition, buyPosition, sellShares, buyShares, makerPrecommitment, nonce, deadline, validUntil, makerNote, takerNote, tradeHash}`. It holds none of the maker's notes: the first acceptance takes them. |
| `POST /relay/rfq/accept` `{quoteId, leg: {proof, pv, relayer, fee, memoHash, hint}}` | `202 {tradeHash, state: "proving"}` once the leg checks: its public values pay `makerNote` and bind the adapter, `tradeHash`, `deadline`, `memoHash` and `hint`, its fee follows the adapter's rule, its nullifiers are unspent, its root is known and its proof verifies, and the price has not moved more than `lastLookBps` (the last look). The maker then proves its leg with `seal rfq leg` against the taker leg's root (`--counterparty-root`: `settle` runs the maker's leg first, and the taker's leg may name the current, uncommitted root). The same command saves the expected payment with `--receive`. The executor submits both legs to `RfqAdapter.settle` only after both commitments match the quote. |
| `GET /relay/rfq/trades/{tradeHash}` | `{tradeHash, state, reason?, transactionHash?, makerLeg?, terms?}`, `state` one of `proving`, `settling`, `settled`, `refused`, `failed`, `expired`. `makerLeg` appears once settled. |

Writes carry admission work. Refusals are `{error, message}`; without a hosted maker each route
answers `503 rfq_unavailable`. Requests to publish listings, send mailbox messages or submit pairs (`POST /relay/rfq/makers`,
`/relay/rfq/messages`, `POST /relay/rfq/submit`) answer `410 unsupported_format`.

`SEAL_MAKER_CONFIG` names the maker's configuration (JSON when it ends in `.json`, else TOML), and
the relayer starts it with its executor; a Sepolia relayer without one runs its own for test USDC
and USDT (`src/runtime/maker/testnet.rs`). There is no separate maker process. The configuration
holds `id`, `paper` (true by default: quote and count hypothetical fills, prove and send
nothing), `rpcUrl` (else `SEAL_RPC_URL`), the `seal` wallet (`cli`, `deployment`, `db`, `keyFile`),
`spreadBps`, `minShares`/`maxShares`, `quoteValiditySecs`, `deadlineSecs`, `settleMarginSecs`,
`lastLookBps`, `maxConcurrentLegs`, `pairs`, `prices` (`source` `uniswap`, a QuoterV2 quote checked
against Chainlink feeds; `binance`; or `fixed`), `rails` (`maxPosition`, `dailyVolume`, a
`maxWindowNotional` kill switch, `maxOpenQuotes` per client), `paperInventory` and
`gas` (charges each quote the settlement's gas). `GET /maker/status` on its loopback `status`
address reports inventory, open quotes and counts of fills and refusals. It keeps no fill
or refusal history. Public `/relay/health` includes readiness and operational counts.
The built-in Sepolia maker also reports test inventory.

## Source layout and validation

- `src/domain/`: sponsored actions, quotes, intent admission and solver routes.
- `src/transport/`: HTTP admission, bounded decoding and blockchain RPC.
- `src/runtime/`: execution policy, signing, broadcast and recovery.
- `src/batch/`: the batch route: pricing, admission, the queue and the four-transaction settlement.
- `src/storage/`: encrypted journals, deferred intents, the intent book and transfer delivery.
- `src/tests/` and `tests/`: behavioral tests, the wire contract and the release vectors.

```sh
cargo +1.94.1 fmt --manifest-path intent-service-rs/Cargo.toml --check
cargo +1.94.1 clippy --locked --manifest-path intent-service-rs/Cargo.toml --all-targets -- -D warnings
cargo +1.94.1 test --locked --manifest-path intent-service-rs/Cargo.toml
```

The web app and the SDK read this service's responses, and both sides test the same copies of
them. `src/tests/relay_wire.rs` builds every exchange of the wire contract (`/relay/info`, each
quote, submission, envelope and status, the roots, the memo store and the pool history) under a
fixed deployment and clock, and fails when they differ from
`scripts/tests/fixtures/relayer-wire/hash-based/`; `scripts/tests/unit/relayer-wire.test.ts`
checks those files against `types.ts` and opens the sealed submission. A change to anything a
client reads therefore needs the fixtures regenerated, and that test passing with them:

```sh
SEAL_UPDATE_WIRE_FIXTURES=1 cargo +1.94.1 test --locked --manifest-path intent-service-rs/Cargo.toml relay_wire
just test-repository
```

`just test-relayer-fork` runs the service against the pool on an Anvil mainnet fork with real
proofs, as `just dev-fork --maker off` starts it; `just measure-gas` does the same and writes
`config/measured-gas.json`.

Database integration checks require a disposable database. Protocol identifiers containing `relay` or `relayer` are fixed protocol identifiers, not user-facing service names.

## Batch route

Where the deployment has a `BatchSettlement` (`batchSettlement` in the configuration, which the
pool must name as its `rootVerifier`), the service also keeps a queue of batch slots and settles
them up to sixteen at a time, only once their fees pay for the batch. `/relay/info` advertises
the route under `batch`
(`{"signer":"0x…","slots":16,"quoteSeconds":43200,"margin":1000,"marginBps":1000,"operations":["transfer","withdraw"],"tiers":[4,8,16],"defaultTier":8,"windows":[3600,14400,43200]}`,
the margin in basis points) only when signing is enabled, the pool points to its
`batchSettlement`, `seal-stark` is installed and the configured public `root16.key` matches
the key compiled into the relayer. A custom key path is fine if the bytes match.

If the service logs `batch route off` with `root_key_missing`, `root_key_unreadable` or
`root_key_mismatch`, check `batch.rootKey`, then `SEAL_BATCH_ROOT_KEY` and the checkout
default. Restore the approved file and restart with the same executor and journal.
The service checks again before each aggregation. The prover still compares the
generated key with that file. A local match alone cannot verify the deployed verifier.

`signer` is the batch signer, the key batch transactions are sent from. It uses
`keccak256("seal/batch-signer/v1" ‖ executor key)` and has its own nonce, so a
pending batch transaction never holds up a direct send. The executor keeps it funded, sending it
six times a batch's worst-case cost whenever it holds less than one (at most once a minute).

- **Quote.** `POST /relay/quote` with `"route":"batch"` for `transfer` or `withdraw` (any other
  operation is `unsupported_operation`) answers every slot at once:
  `{"quotes":[{"window":3600,"quote":{…}},…]}`, a quote for each tier (4, 8 and 16, the batch
  size the slot pays its share of) at each wait window `/relay/info` lists (3600, 14400 and
  43200, or 1 h, 4 h and 12 h, subject to the limits below), tier by tier, windows ascending. Each
  is a quote of its own, with its own id and fee note, so each serves one submission; the
  client submits the one picked. The request names no `tier` or `timeoutSeconds`: one that does
  is 400. The fee is the slot's share of a batch of its tier,
  `ceil(cost(tier) / tier)`, so tier 16 is the cheapest and tier 4 the most likely to settle
  soon, plus its own payout's gas (200,000 for an ERC-20 withdrawal, 300,000
  more out of Aave) and its fee note's claim share, with `batch.marginBps` on top and no profit
  floor, converted as a direct fee is. It is priced at the start price, the next block's base fee
  raised by 12.5% plus the tip, which `networkCost.gasPriceWei` reports. `cost(n)` is the gas of
  the four-transaction route: the measured `batch` row (`config/measured-gas.json`) less
  `279,208` per row, with the 15% measured-gas allowance (without a measurement `15,960,000`),
  plus `279,208 · n` and one `commitRoot` allowance. `newRoot` adds the root commit as on the
  direct route. Each quote carries `"route":"batch"`, its `"tier"` (signed with the rest) and
  `"sizeClass":196608`, `networkCost.pricing` is `batch-share-plus-margin`, and its deadline is
  its window away. The request costs admission work as any quote does; its cooldown is kept
  apart from the direct quote's, so a review asks both at once. A Sepolia relayer in `test-subsidy`
  prices batch slots, as it does direct sends, at Ethereum mainnet's gas
  (`transport::reference_gas`), and judges a batch's cover at that price too, so a queue there
  behaves as one on mainnet would. It signs at Sepolia's own fee caps.
- **Sepolia settlement.** Under [EIP-8037](https://eips.ethereum.org/EIPS/eip-8037), a
  new token balance can require state gas beyond the execution cap. For the configured
  settlement contract's final `settle` call on Sepolia, use an RPC that supports
  `eth_estimateGas` by block hash with a 24,000,000 gas ceiling. The service pads
  the estimate within that ceiling and checks fee coverage for the full signed
  limit. A receipt can use much less. The first three calls and Ethereum mainnet
  keep the 16,777,216 gas ceiling.
- **Submit.** The same sealed envelope as a direct submission, one `transact` action whose
  `actionHash` is the batch tag (`"seal/batch"`, left-aligned) and whose `proof` attachment is the
  postcard `ClientProof` (about 95 KB, at most 120,000 bytes). Admission opens and checks it as
  `relay::check` does, requires the public values the proof carries to be the ones sent, runs
  `seal-stark batch-check` (proof, terms, tag; it prints the two nullifiers), and requires both
  nullifiers unspent and held by no other slot and the root known to the pool, or under a
  `newRoot` quote the pool's current root, while unpaid root commits leave room in
  `rootCommitBudgetWei`. Admission sends no transaction: the engine commits such a root at its
  next block (see Settling). A withdrawal paying ETH to an address with code is admitted only if
  the pool's transfer to it succeeds with the batch's 50,000 gas, else it is `invalid` with
  `payout_refused`. A refund must be able to settle before
  the deadline, and the deadline must be at least `aggregateTimeoutSeconds` + 48 + 300 seconds
  away (the longest aggregation, four blocks and five minutes in the queue). The answer is 202
  with the slot's status.
- **Status.** `GET /relay/status/{quote id}` answers `{"state","route":"batch","deadline",
"reason"?,"transactionHash"?}`; `state` is `queued`, `aggregating`, `settling`, `settled`
  (`transactionHash` is the transaction that settled it, whoever sent it), `skipped` (the pool
  skipped it: `spent`, `expired`, `aave_unavailable`, `refund_early`, `unknown_root`; it was not
  charged), `released` (`deadline`, `root_changed`, `root_commit_budget`, `invalid_proof`, `aggregation_failed`,
  `payout_failed`, `settlement_failed`, `not_covered`: prove again on the direct route) or
  `expired`. A slot released after its batch was certified (`settlement_failed`, `not_covered`)
  can still be settled by anyone holding that batch until its notes are spent or its deadline
  passes; the engine watches it and answers `settled` if it lands. Proving again on the direct
  route spends the same notes, so only one of the two lands.
- **Queue.** `GET /relay/batch` answers, from memory and rebuilt each block, the whole queue:
  `{"enabled","operations","slots","tiers","defaultTier","windows","marginBps","block","updatedAt",
"queue":{"queued","oldestWaitSeconds","coverageBps","triggerGasPriceWei","toFill":{"4","8","16"},"nextDeadline"},
"inFlight":{"stage","slots","since","etaSeconds"}|null,
"gas":{"priceWei","baseFeeWei","median30dWei","hours","since","source"},
"forecast":[{"tier","window","etaSeconds","probability"}],
"history":{"admitted24h","settled24h","batches24h","medianWaitSeconds","lastSettledAt","aggregationSeconds"}}`.
  `coverageBps` is how much of the next batch the queued fees pay for at the current price,
  `triggerGasPriceWei` the price at which they would pay for all of it, `toFill` how many more
  slots of each tier would. `gas.median30dWei` is the median of the last 30 days' hourly median
  base fees (of mainnet on a Sepolia `test-subsidy` relayer, `source` `mainnet`), backfilled from
  `eth_feeHistory` and kept in `seal_batch.gas`; `hours` says how much of the 30 days it has. A
  `forecast` entry is the chance that a slot of that tier, sent now, settles within that window,
  counting arrivals at the last day's rate. With the route off it answers
  `{"enabled":false,"reason"}`.
- **Settling.** At each block the engine drops slots that can no longer settle, then ranks the
  queued slots (one whose deadline is within the start horizon first, by deadline; then by fee
  value; then first admitted), takes up to sixteen, at most two paying out of Aave, and starts a
  batch when their fees, valued as a direct fee is, cover `cost(n)` with the margin at the start
  price and either the batch is full, a slot would otherwise miss its deadline, no slot joined
  for two blocks (so a wallet's several sends go into one batch), or the oldest has waited
  `batch.targetWaitSeconds`. If only `batch.urgentMarginBps` is covered, it starts only to save a
  slot about to miss its deadline, and that batch's fee caps are held to the thinner margin. A slot whose token payout the token would refuse (an `eth_call` of `transfer` from the
  pool to its recipient) is released first, since a refused ERC-20 transfer reverts the whole
  batch; this is checked again before each transaction. Before all of that, at each block, the
  engine sends `commitRoot` through the executor for every root that queued `newRoot` slots were
  proved against and the pool does not know yet, once per root (saved on its slots, so a restart
  neither loses nor repeats it; sent again only if it stays unmined for 60 seconds while the
  executor is free). Such a slot joins no batch until its root is known; one whose root a note
  overtook before the commit landed is released (`root_changed`). The commit is within the
  executor's gas price cap and its per-transaction and daily budgets and `rootCommitBudgetWei`,
  and waits while another executor transaction is unmined. Once unpaid commits use up
  `rootCommitBudgetWei` for the day, admission refuses `newRoot` slots (`service_at_capacity`)
  and queued ones whose root is not committed are released (`root_commit_budget`). The slot's quote priced it; a slot that never settles leaves
  it unpaid, and the log says so (`batch slot finished` with its `rootCommit`).
  It runs `seal-stark aggregate --slots 16 --key root16.key --threads N --out DIR` at the lowest
  CPU and I/O priority (`nice` 19, `ionice` idle, `oom_score_adj` 1000 on Linux), killed after
  `batch.aggregateTimeoutSeconds`. Meanwhile the engine keeps expiring and resolving queued
  slots and reporting the queue, and direct sends go on as before. A failure returns the slots
  to the queue, releasing any whose proof `batch-check` now refuses and any after two failures.
  The five-minute `batch aggregation failed` counters distinguish `timeout`, `killed` (SIGKILL)
  and `other`. A timeout counts as a failure. SIGKILL can indicate memory pressure. The engine
  retries it without charging a failure, recomputing every large layer
  (`SEAL_LAZY_LDE_LAYERS=all`). `batch-check` runs at most two at a time;
  a third submission waits up to ten seconds, then gets 503. The engine then sends
  `authenticateCompact` twice, `certify` and `settle` to the `BatchSettlement` from the batch
  signer, through its own nonces and the journal. Before each it checks
  again which slots are still live, simulates the transaction, and signs it with a fee cap at
  which what the batch has spent (from the receipts) and may still spend stays within the live
  fees (the first with the margin at the start price, `settle` by its own simulated gas); a fee
  raise is sent only within that cap. Without cover it waits; in the last block the deadlines
  allow it sends at the cap the fees cover for what is left, and failing that releases the slots
  (before the first transaction it returns them to the queue). A transaction counts for its step
  only when its calldata is that step's and it has `confirmations` blocks; a nonce another
  transaction took counts only after two blocks without a receipt. A first transaction stuck
  below the price for ten minutes, or one whose slots' deadlines passed, is replaced at its nonce
  by a zero-value transfer from the batch signer to itself. Which slots settled is read from the chain: a slot
  whose notes were spent into its own outputs (`SealPool.Transact` with its nullifiers and
  commitments) settled, whoever sent the transaction, and its fee note and memo are kept;
  `settle`'s receipt is saved before any slot is finished. Slots, their proofs and memos, and the
  batch in flight are kept in PostgreSQL (`seal_batch`, at most one open batch per executor), so a
  restart resumes them. The route runs only on Ethereum mainnet, Sepolia and local forks (chain
  ids 1, 11155111, 31337, 31338, 31339); elsewhere `/relay/info` leaves it out
  (`chain_unsupported` in the log).

`batch` in the configuration (all optional):

| Key                       | Default                                                                                        | Meaning                                                                                                                                                                     |
| ------------------------- | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `marginBps`               | 1000                                                                                           | What a batch must earn over its cost, in basis points.                                                                                                                      |
| `quoteSeconds`            | 43200                                                                                          | The longest wait window offered: windows past it are left out. Up to 86,400, and at least `aggregateTimeoutSeconds` + 468 (the admission horizon and two minutes to prove). |
| `targetWaitSeconds`       | 1200                                                                                           | A covered batch starts once its oldest slot has waited this long, full or not: 60 to 43,200.                                                                                |
| `urgentMarginBps`         | 200                                                                                            | The thinner margin at which a batch still starts to save a slot about to miss its deadline: at most `marginBps`.                                                            |
| `threads`                 | the machine's cores                                                                            | `seal-stark aggregate --threads`, 1 to 64. The prover runs at low priority. Check direct send latency under load.                                                  |
| `sealStark`               | `SEAL_STARK_BIN`, else `crates/target/release/seal-stark`                                      | The prover binary.                                                                                                                                                          |
| `rootKey`                 | `SEAL_BATCH_ROOT_KEY`, else `seal-pool/packages/contracts/test/fixtures/seal/batch/root16.key` | The 16-slot root key the deployed verifier was generated from.                                                                                                              |
| `scratch`                 | the prover's own                                                                               | `seal-stark aggregate --scratch` (a directory, or `off`).                                                                                                                   |
| `aggregateTimeoutSeconds` | 1800                                                                                           | When an aggregation stops. Local fork qualification records the completed steps.                                                                                        |

A quoted window must be at least `aggregateTimeoutSeconds + 468` and at most
`batch.quoteSeconds`. The default 1,800-second timeout fits every standard window.
Above 3,132 seconds the one-hour window disappears. A wallet that needs that window
to commit a fresh root cannot use this batch route. When no window fits, new batch
quotes stop while existing slots can still resolve.

An upgrade keeps explicit saved batch settings. When a setting is absent, the running
binary supplies its default. Inspect the `batch route ready` startup log for the effective
timeout, thread count, selection and admission margins and offered windows. Use the
[release host procedure](../docs/operations/COSTS.md#historical-proving-times-and-the-release-host)
to measure queue, proof and receipt times before enabling the route.

### Ethereum transaction submission

On chain ID 1 the executor submits direct spends privately through Flashbots Protect. Transactions larger than 131,072 signed bytes go to the Flashbots bundle relay by default. Operators can set `submitter.privateRpcUrl`, replace `submitter.builders` with reviewed HTTPS endpoints, and set `submitter.bundleBlocks` (default 3). The submitter authenticates the exact bundle body with a separate process-local key. Configured builders receive signed calldata, its arrival time and target blocks and can link submissions from the same session. Select only operators trusted with that information.

The direct private RPC and bundle clients refuse HTTP redirects. If an endpoint moves, update the configured URL. The builder set has a five-second request window. A matching JSON-RPC reply with a bundle hash establishes admission. The default relay accepts at most [300,000 bytes per bundle](https://docs.flashbots.net/flashbots-auction/advanced/rpc-endpoint). A refusal never triggers a public broadcast of the proof.

For an oversized two-proof RFQ, the executor saves the signed bytes in its encrypted journal before sending. After a missed block or a restart, it checks the nonce and simulates the original transaction before retrying through the configured builders. All retries use the same nonce, signature and budget reservation. Each request sets `maxTimestamp` to the RFQ deadline. Retries stop when the nonce is consumed or fewer than two slots remain. Normal gap repair can then free an unused nonce. The maker checks the on-chain `RfqSettled` event for the trade.

With `ETHEREUM_MAINNET_RPC` set to an archive RPC, run `just full-e2e-test --builder-fallback` as an unprivileged user. The browser swaps USDC for WETH on a local chain with two loopback builders. One acknowledges without including. The other misses the first target and then submits the identical transaction to Anvil. The test writes the signed size, target blocks, local latency and receipt gas to `.local/app-ui-e2e/rfq-builder.json`. Public builder inclusion still needs separate measurement.

Use `--builder-restart` instead to stop and restart the relayer after the first missed target. The browser must warn that settlement is uncertain. Both wallets must recover the exact trade after the backup includes the saved transaction. Use `--builder-expiry` to miss every target. The original trade must stay unmined, the wallets must keep their inventory, and a single empty self-transfer must consume the unused nonce. Run each drill separately on a disposable fork.

In the [recorded local run](../docs/operations/evidence/ethereum-rfq-builder-fork.json) at Ethereum fork block 26,610,259 the two-proof RFQ used 164,740 bytes of calldata and 164,857 signed bytes. Both builders received the same signed trade for blocks 26,610,374 and 26,610,375. Only the backup included it, at the second target. The transaction used 10,035,827 gas. The 11,156 ms interval covers the first request through the backup's local submission. One controlled retry cannot establish a public inclusion rate.

The checked-in fork measurements give 79,940–83,140 calldata bytes for single-transaction direct claims, payments, withdrawals and ETH conversions. A three-slot batch used four transactions of 61,956, 57,636, 80,772 and 2,020 calldata bytes. In [mixed batches of 4, 8 and 16 withdrawals](../docs/operations/evidence/ethereum-mixed-batches-fork.json) each of the four transactions was at most 80,889 signed bytes. A batch can total more than 128 KiB while every transaction is below that threshold. Public RFQ and batch inclusion latency on Ethereum still needs a funded measurement. [Fork measurements](../config/measured-gas.json) · [Flashbots bundle RPC](https://docs.flashbots.net/flashbots-auction/advanced/rpc-endpoint) · [Protect RPC](https://docs.flashbots.net/flashbots-protect/overview)
