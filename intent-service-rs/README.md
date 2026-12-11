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
| Relayed actions     | `withdraw`, `transfer` and `consolidate` (`/relay/quote`, `/relay/submit`, `/relay/status/{id}`). A submission is one sealed frame of 96 KiB (one transact) or 192 KiB (a consolidation and the transact that pays its fee). The service checks each STARK proof natively, binds its context (`relayer`, `fee`, `expiry`, `actionHash = 0`) and scope to the quote, simulates it and sends it. Every direct transaction carries one proof: no `multicall`. A consolidation's transact goes first, the consolidation once that is mined. Transfers and withdrawals may also take the [batch route](#batch-route). |
| Fee notes           | A `transfer` or `consolidate` pays the relayer in output 2: the service checks `cmOut[2] = noteCommitment(feePosition, fee, pre)` against the quote's fee note, itself, never by `eth_call`. `pre` is a fresh precommitment of `SEAL_FEE_SPEND_KEY` (8 KoalaBear elements) for each quote. Each fee note the pool records is kept in the fee ledger beside the journal; `seal-intent-service export-fees PATH` writes them for `seal --raw-keys payment import --role fee`. A `withdraw` pays its fee publicly, out of `publicOut`. |
| Submitter           | Signed transactions go to the public mempool through `SEAL_RPC_URL`. A transaction over `submitter.bundleAboveBytes` (default 131,072, the 128 KiB Geth and Reth pools keep) goes as a bundle (`eth_sendBundle`) to each URL in `submitter.builders`, for `bundleBlocks` blocks; with no builders it goes to the mempool too. One proof per transaction keeps every relayed transaction under the limit today, so no builder is configured by default. |
| Roots               | A proof names the newest committed root when it holds its notes, else the pool's current root, which its transaction commits inline; that quote is asked with `newRoot` and its one fee prices the commit's gas. No keeper, no timer; the only root transactions of the relayer's own commit a batch slot's `newRoot` root. A root neither committed nor current is refused as `simulation_failed` / `UnknownRoot`, and the client proves again. |
| Memo store          | Keeps each action's 1,502-byte memo by its `memoHash` (`GET`/`PUT /memos/{memoHash}`, `GET /memos/feed`), served to anyone. A memo the service carried in a submission is kept once its transaction is mined; an uploaded one once a mined event binds its hash, provisionally before that. |
| Pool history        | Keeps every finalized `SealPool` log and serves it at `/history/logs`, so an app on a new device need not read them from its RPC. The first block is the deployment's. |
| Status              | `GET /relay/health` reports the head, executor, deferred work and the last day's outcomes; `GET /relay/checks` checks the mirrors and any sites set in `SEAL_STATUS_SITES` (none by default). |
| Setup and operation | `init`, `setup`, `run` and an owned PostgreSQL cluster: one process serves the API and executes. |

See [the operator guide](../docs/operations/SIMPLE_RELAYER.md) for the endpoints and their limits.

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
quotes price them too (see [Pricing](#pricing)), and execution uses the simulated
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

The recommended HTTPS origin is `https://intent.sealpool.app`. Configure its DNS, certificate and reverse proxy before setting `SEAL_RELAYER_ORIGIN` and the frontend's `relayerUrl`.

The package and primary executable are named `seal-intent-service`. Use `intent-service-rs/` for source and build commands. Keep one running executor per identity and preserve its encrypted recovery journal.

## Run from this directory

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

A taker and a maker trade privately through `RfqAdapter`: each proves one transact that pays the
other a note, both bound to one trade hash (`seal-pool/packages/sdk/src/stark/rfq.ts`;
`src/domain/rfq.rs` matches it). The relayer hosts the maker itself and answers takers over
HTTP; there is no mailbox, listing or signature. The configuration's `rfq` section is
`{"adapter": "0x…", "openTradesPerClient": 1, "maxTrades": 1000}`; `make run` binds `adapter` to
the run's `sealPool.rfqAdapter`.

| Endpoint | Behaviour |
| --- | --- |
| `GET /relay/rfq/makers` | `{makers: [{id, pairs: [{sellPosition, buyPosition}], minShares, maxShares, quoteSeconds, deadlineSeconds}]}`, pairs from the taker's side. |
| `POST /relay/rfq/quote` `{sellPosition, buyPosition, sellShares, takerPrecommitment}` | A firm quote: `{quoteId, maker, adapter, chainId, sellPosition, buyPosition, sellShares, buyShares, makerPrecommitment, nonce, deadline, validUntil, makerNote, takerNote, tradeHash}`. It holds the maker's notes that would pay it until `validUntil`. |
| `POST /relay/rfq/accept` `{quoteId, leg: {proof, pv, relayer, fee, memoHash, hint}}` | `202 {tradeHash, state: "proving"}` once the leg checks: its public values pay `makerNote` and bind the adapter, `tradeHash`, `deadline`, `memoHash` and `hint`, its fee follows the adapter's rule, its nullifiers are unspent, its root is known and its proof verifies, and the price has not moved more than `lastLookBps` (the last look). The maker then proves its leg with `seal rfq leg`, settles both with `RfqAdapter.settle` through the executor, and records the taker's note with `seal rfq receive`. |
| `GET /relay/rfq/trades/{tradeHash}` | `{tradeHash, state, reason?, transactionHash?, makerLeg?, terms?}`, `state` one of `proving`, `settling`, `settled`, `refused`, `failed`, `expired`. `makerLeg` appears once settled. |

Writes carry admission work. Refusals are `{error, message}`; without a hosted maker each route
answers `503 rfq_unavailable`. Requests to publish listings, send mailbox messages or submit pairs (`POST /relay/rfq/makers`,
`/relay/rfq/messages`, `POST /relay/rfq/submit`) answer `410 unsupported_format`.

`SEAL_MAKER_CONFIG` names the maker's configuration (JSON when it ends in `.json`, else TOML), and
the relayer starts it with its executor; a Sepolia relayer without one runs its own for test USDC
and USDT (`src/runtime/maker/testnet.rs`). There is no separate maker process. The configuration
holds `id`, `paper` (true by default: quote and record hypothetical fills, prove and send
nothing), `rpcUrl` (else `SEAL_RPC_URL`), the `seal` wallet (`cli`, `deployment`, `db`, `keyFile`),
`spreadBps`, `minShares`/`maxShares`, `quoteValiditySecs`, `deadlineSecs`, `settleMarginSecs`,
`lastLookBps`, `maxConcurrentLegs`, `pairs`, `prices` (`source` `uniswap`, a QuoterV2 quote checked
against Chainlink feeds; `binance`; or `fixed`), `rails` (`maxPosition`, `dailyVolume`, a
`maxWindowNotional` kill switch, `maxOpenQuotes`, `maxQuotedShareBps`), `paperInventory` and
`gas` (charges each quote the settlement's gas). `GET /maker/status` on its loopback `status`
address reports quotes, fills, inventory and refusals; `/relay/health` reports the same under
`maker`.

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
them sixteen at a time, only once their fees pay for the batch. Sepolia has none, so it runs the
direct route only. `/relay/info` advertises the route under `batch`
(`{"slots":16,"quoteSeconds":3600,"margin":1000,"marginBps":1000,"operations":["transfer","withdraw"]}`,
the margin in basis points) only when it runs: `batchSettlement` set, `seal-stark` and
`root16.key` on disk, and signing on.

- **Quote.** `POST /relay/quote` with `"route":"batch"` for `transfer` or `withdraw` (any other
  operation is `unsupported_operation`). The fee is a slot's share of a full batch,
  `ceil(cost(16) / 16)`, plus its own payout's gas (200,000 for an ERC-20 withdrawal, 300,000
  more out of Aave) and its fee note's claim share, with `batch.marginBps` on top and no profit
  floor, converted as a direct fee is. It is priced at the start price, the next block's base fee
  raised by 12.5% plus the tip, which `networkCost.gasPriceWei` reports. `cost(n)` is the gas of
  the four-transaction route: the measured `batch` row (`config/measured-gas.json`) less
  `279,208` per row, with the 15% measured-gas allowance (without a measurement `15,960,000`),
  plus `279,208 · n` and one `commitRoot` allowance. `newRoot` adds the root commit as on the
  direct route. The quote carries `"route":"batch"` and `"sizeClass":196608`,
  `networkCost.pricing` is `batch-share-plus-margin`, and its deadline is `batch.quoteSeconds`
  away (default 3600; `timeoutSeconds` may shorten it).
- **Submit.** The same sealed envelope as a direct submission, one `transact` action whose
  `actionHash` is the batch tag (`"seal/batch"`, left-aligned) and whose `proof` attachment is the
  postcard `ClientProof` (about 95 KB, at most 120,000 bytes). Admission opens and checks it as
  `relay::check` does, requires the public values the proof carries to be the ones sent, runs
  `seal-stark batch-check` (proof, terms, tag; it prints the two nullifiers), and requires both
  nullifiers unspent and held by no other slot and the root known to the pool, or under a
  `newRoot` quote the pool's current root. Admission sends no transaction: such a root is
  committed by the engine only for a batch it has chosen. A refund must be able to settle before
  the deadline, and the deadline must be at least `aggregateTimeoutSeconds` + 48 + 300 seconds
  away (the longest aggregation, four blocks and five minutes in the queue). The answer is 202
  with the slot's status.
- **Status.** `GET /relay/status/{quote id}` answers `{"state","route":"batch","deadline",
  "reason"?,"transactionHash"?}`; `state` is `queued`, `aggregating`, `settling`, `settled`
  (`transactionHash` is the transaction that settled it, whoever sent it), `skipped` (the pool
  skipped it: `spent`, `expired`, `aave_unavailable`, `refund_early`, `unknown_root`; it was not
  charged), `released` (`deadline`, `root_changed`, `invalid_proof`, `aggregation_failed`,
  `payout_failed`, `settlement_failed`, `not_covered`: prove again on the direct route) or
  `expired`. A slot released after its batch was certified (`settlement_failed`, `not_covered`)
  can still be settled by anyone holding that batch until its notes are spent or its deadline
  passes; the engine watches it and answers `settled` if it lands. Proving again on the direct
  route spends the same notes, so only one of the two lands.
- **Settling.** At each block the engine drops slots that can no longer settle, then takes up to
  sixteen queued slots, first admitted first, at most two paying out of Aave, and starts a batch
  only when their fees, valued as a direct fee is, cover `cost(n)` with the margin at the start
  price. Sixteen slots do at the price they were quoted at; fewer (down to one) only once gas is
  cheaper. A slot whose token payout the token would refuse (an `eth_call` of `transfer` from the
  pool to its recipient) is released first, since a refused ERC-20 transfer reverts the whole
  batch; this is checked again before each transaction. If the batch holds `newRoot` slots whose
  root is not yet known, it first sends `commitRoot` through the executor and waits for it; a
  root a note overtook releases those slots (`root_changed`) and holds back commits for an hour.
  It runs `seal-stark aggregate --slots 16 --key root16.key --threads N --out DIR` (with
  `oom_score_adj` 1000 on Linux, killed after `batch.aggregateTimeoutSeconds`; a failure returns
  the slots to the queue, releasing any whose proof `batch-check` now refuses, and any after two
  failures), then sends `authenticateCompact` twice, `certify` and `settle` to the
  `BatchSettlement` through the executor's signer, nonces and journal. Before each it checks
  again which slots are still live, simulates the transaction, and signs it with a fee cap at
  which what the batch has spent (from the receipts) and may still spend stays within the live
  fees (the first with the margin at the start price, `settle` by its own simulated gas); a fee
  raise is sent only within that cap. Without cover it waits; in the last block the deadlines
  allow it sends at the cap the fees cover for what is left, and failing that releases the slots
  (before the first transaction it returns them to the queue). A transaction counts for its step
  only when its calldata is that step's and it has `confirmations` blocks; a nonce another
  transaction took counts only after two blocks without a receipt. A first transaction stuck
  below the price for ten minutes, or one whose slots' deadlines passed, is replaced at its nonce
  by a zero-value transfer to the executor. Which slots settled is read from the chain: a slot
  whose notes were spent into its own outputs (`SealPool.Transact` with its nullifiers and
  commitments) settled, whoever sent the transaction, and its fee note and memo are kept;
  `settle`'s receipt is saved before any slot is finished. Slots, their proofs and memos, and the
  batch in flight are kept in PostgreSQL (`seal_batch`, at most one open batch per executor), so a
  restart resumes them. The route runs only on Ethereum mainnet and local forks (chain ids 1,
  31337, 31338, 31339); elsewhere `/relay/info` leaves it out (`chain_unsupported` in the log).

`batch` in the configuration (all optional):

| Key                        | Default | Meaning |
| -------------------------- | ------- | ------- |
| `marginBps`                | 1000    | What a batch must earn over its cost, in basis points. |
| `quoteSeconds`             | 3600    | How long a batch quote, and so its slot, lasts: up to 86,400, and at least `aggregateTimeoutSeconds` + 468 (the admission horizon and two minutes to prove). |
| `threads`                  | 2       | `seal-stark aggregate --threads`. |
| `sealStark`                | `SEAL_STARK_BIN`, else `crates/target/release/seal-stark` | The prover binary. |
| `rootKey`                  | `SEAL_BATCH_ROOT_KEY`, else `seal-pool/packages/contracts/test/fixtures/seal/batch/root16.key` | The 16-slot root key the deployed verifier was generated from. |
| `scratch`                  | the prover's own | `seal-stark aggregate --scratch` (a directory, or `off`). |
| `aggregateTimeoutSeconds`  | 900     | When an aggregation is stopped. |
