# Intent Service

The service provides execution of intents authorized by users. An intent includes
the operation, its authorized execution terms, an accepted fee quote, and the
proof or signature required for that operation. The executor signs the resulting
transaction and pays gas; contracts enforce the authorized terms.

Use the [intent service guide](SIMPLE_RELAYER.md): `make init` creates
an executor and private `.env`; `make run` prints its address and balance and
starts the HTTPS service. Supply one database URL, or none: `make run` then
creates a PostgreSQL of its own. It also switches to its own PostgreSQL when the
configured database lets it connect but refuses its tables, and says so in one
line; a database that is only unreachable is kept. On Sepolia it creates and
funds the [solver's key](SIMPLE_RELAYER.md#solver). Only valid declined intents
are posted to the deferred-intent PostgreSQL tables; execution recovery and earnings remain local. Encrypted transfer delivery uses a separate durable schema.

A relayer, with its Tor and IPFS mirror, runs on a 1 vCPU, 1 GB, 25 GB VPS; one that also
settles batches needs 2 vCPU and 4 GB. See
[Hardware](SIMPLE_RELAYER.md#hardware) for what each part uses and which ports to open.

## Hosted Sepolia intent service

The selected deployment configuration, or the build-time `VITE_SEAL_RELAYER`
binding for a testnet run, supplies an HTTPS `relayerUrl`, such as
`https://intent.sealpool.app`, with `private-queue`. The frontend discovers the
submission key from that trusted origin and sends encrypted intents; it receives
no database credentials. The browser-only sandbox does not submit transactions.
The submission selector checks `/relay/info` and shows Reachable or Offline. Reachable
means the API is reachable for the selected chain and pool; execution still
requires a funded executor and a valid quote. The app's
[Status page](../guides/APP_TOUR.md#status) reads the public `/relay/health` endpoint for
the executor balance, solver, order book and recent outcomes, and
`/relay/checks` for the mirrors and any configured sites; see
[Frontend and health](SIMPLE_RELAYER.md#frontend-and-health).

`make init` once and `make run` start the service on the checkout's committed
Sepolia run (`config/sepolia`), or on the run `SEAL_TESTNET_RUN`
selects. Initialization selects `simulate`; review
the configuration before enabling capped `test-subsidy` signing and funding the
printed executor with Sepolia ETH. Mock-token fees do not cover real gas costs.
Back up `.env` and the local encrypted journal before funding. See the
[single-service guide](SIMPLE_RELAYER.md).

Intent execution and transfer delivery are separate. A deployment using
`recoveryMode: "local"` with `transferDelivery: "relayer"` tries encrypted
delivery through the HTTPS service and falls back to sharing a file when that
service is unavailable. Wallet-paid transfers use the same optional delivery
path. See [Private transfers](../guides/SEND.md) and [Transfer delivery](../protocol/TRANSFER_DELIVERY.md).

The frontend has no direct PostgreSQL path and never receives database
credentials. On Sepolia, `make run` follows the selected deployment. When it
names a new pool, it moves the saved configuration with the same executor,
keys, policy and limits, and rebinds the adapters, pins and solver. Follow the
[recovery instructions](../../intent-service-rs/SETUP.md) before changing
pools. Unfinished operations in the previous journal can block the switch.
Elsewhere an installed service stays bound to its pool. A new pool needs a
new instance.

## Mock testnet

Select a run with a `sealPool` deployment using `SEAL_TESTNET_RUN`. A new instance starts in simulate mode. SQL migration numbers describe installation order, not wire formats.

## What the service relays

The service relays for the hash-based pool, `SealPool`: `withdraw` (a public fee out of `publicOut`), `transfer` (any transact with no public output, paying the relayer a fee note in output 2) and `consolidate` (the transfer-shaped transact that pays its fee note, then the consolidation of up to eight notes). Each transaction carries one proof and targets the configured pool; an arbitrary client target is never accepted. It keeps memos by `memoHash` and serves the pool's finalized history; see [Run a Relayer](SIMPLE_RELAYER.md#the-hash-based-pool). The same service can also act as an order hub, a solver, a private RFQ maker and a sweeper for sponsored deposits and deposit addresses, each enabled by its own configuration ([Run a Relayer](SIMPLE_RELAYER.md#order-hub)). Where the deployment has a batch settlement contract it also settles transfers and withdrawals in batches of up to sixteen ([Batch settlement](#batch-settlement)).

On Ethereum, `prepare-relayer.ts` creates a simulation configuration with candidate fee feeds selected by the underlying token address and decimals. The Ethereum launch listing has five priced underlyings across six positions. WBTC uses WBTC/BTC × BTC/USD. The operator must review the proxies, freshness limits and budgets before enabling signing. [Ethereum fee policy](../../config/relay-oracles.ethereum.json) · [Chainlink proxy API](https://docs.chain.link/data-feeds/api-reference)

A quote charges `(gas × (nextBaseFee + priorityFee) + claimShare) × (1 + serviceMarkupBps / 10000) + minimumProfitWei`, converted to the fee token and rounded up. The Gas Station page shows the same numbers. `gas` is the measured gas of the relayed action from `config/measured-gas.json`, in its two-note form, plus a 15% allowance (`measuredGasAllowanceBps`, 11500) and never above `actionGas`; where nothing was measured it is `actionGas` itself. On Sepolia, whose gas schedule prices state creation higher than mainnet's, a `test-subsidy` relayer charges what the action would cost on Ethereum mainnet: the measurements (else Ethereum's `actionGas` budgets) at mainnet's gas price, read from public mainnet endpoints. It still signs within `actionGas` raised to Sepolia floors. Quotes say which price they used in `networkCost.gasPriceSource` ([details](SIMPLE_RELAYER.md#sepolia-fees-at-the-ethereum-mainnet-gas-price)). A `profitable` Sepolia relayer ignores the measurements and quotes `actionGas` at Sepolia's price. `just measure-gas` measures the relayed actions on an Ethereum fork with real proofs (`scripts/tests/integration/relayer-seal-fork.ts`): the [receipts](COSTS.md#measured-receipts) include both directions of the ETH conversion. The relayer uses the larger two-note measurement when pricing a conversion. The allowance covers variation in the token, reserve state and tree. The relayer checks its current simulation before signing. A `consolidate` quote is priced at its fee transact and the consolidation together (`consolidate-relayed`). `nextBaseFee` and `priorityFee` come from `eth_feeHistory` over the last ten blocks: the next block's base fee and the median tip those blocks paid, or `eth_maxPriorityFeePerGas` when they report none. The executor signs that same tip, under a fee cap of twice the next base fee plus the tip. `claimShare` is one eighth of the measured eight-note consolidation, with the same allowance, charged to actions paid with a fee note. Each relayer sets its own `serviceMarkupBps` (default 1000, which is 10%), optional `serviceMarkupBpsByOperation` and `minimumProfitWei` (default 0), and `/relay/info` advertises them under `pricing`.

A quote asked with `"newRoot": true` is for an action whose notes are newer than every committed root: it proves against the pool's current root, and the quote's one fee also covers `commitRoot`'s measured gas with the same allowance (the [`commit-root` receipt](../../config/measured-gas.json) plus 15% rounded up, capped at 1,500,000 gas, or the cap if unmeasured) at the same gas price and markup, without a second `minimumProfitWei`. Without `newRoot` the quote prices no commit, and a proof against an uncommitted root is refused. The relayer never signs a spend that commits a root inline: a deposit landing first would revert it for good. It accepts a `newRoot` direct send, sends `commitRoot` from the executor on its own nonce lane by the usual route (`root_commit_pending`), and signs the spend at a later block, once the pool knows the root. A note landing before the commit costs the relayer only that commit: the spend fails as `simulation_failed` / `UnknownRoot`, and its notes wait an hour before another `newRoot` send of them is accepted. The commit that lost the race committed a later root holding them, so their owner can prove against it at once. The relayer runs no root keeper. Its only transactions of its own for a root are these commits and the commit of a `newRoot` batch slot's root, each priced by its action's quote and held to `rootCommitBudgetWei` until a fee pays for it ([Batch settlement](#batch-settlement); [roots](SIMPLE_RELAYER.md#the-hash-based-pool)).

The daily budget (`dailyBudgetWei`) holds each executor transaction's signing cap while it is unmined, and then what its receipt says it cost (`gasUsed × effectiveGasPrice`, plus the L1 fee where there is one). `rootCommitBudgetWei` (default 0.05 ETH) bounds, within it, what root commits no fee has paid for yet cost each UTC day: a commit reserves its signing cap until a complete receipt gives the actual cost, and stops counting once the spend it was sent for is confirmed or the batch slots proved against its root settle. Past it, `newRoot` sends wait (`root_commit_budget`), `newRoot` batch slots are refused (`service_at_capacity`), and queued ones whose root is not yet committed are released (`root_commit_budget`).

A new relayer starts with `actionGas` of 6 million for `transfer` and `withdraw` and 12 million for `consolidate` (9, 9 and 18.5 million on Sepolia). Operators with an existing policy can compare it with `config/measured-gas.json`.

A quote has no separate price lifetime: its deadline is the intent's execution deadline. The relayer is protected by its check at signing. It signs only while the fee still covers the simulated gas at the current price, plus the claim share and its floor; otherwise the action waits. In Sepolia `test-subsidy` mode the executor pays test gas without that check, within its per-transaction, balance and daily caps. The user is protected by the proof's deadline: the action can execute only before it, and only for the fee the user authorized.

A direct quote lasts at most **600 seconds**, the default. `POST /relay/quote` accepts an optional `timeoutSeconds` from 24 to 600. The relayer requires two full slots before signing or resending a direct action. Signed transactions remain monitored for receipts as their deadlines approach. The deadline is covered by the quote's EIP-712 signature and bound into the execution action, and `/relay/info` reports `defaultTimeoutSeconds` and `maxTimeoutSeconds`. A quote is priced at the current gas, read once a block in the background for every quote of that block, so a longer one could be spent when gas is dearer. Contracts reject deadline zero, so it must never be sent as an execution deadline. A small execution fee to cover gas applies. Review the current quote before authorizing the intent.

### Wallet fee limits on Ethereum and Base

The wallet checks the offered charge against its own gas and price reads. On Ethereum, Base
and their forks this applies to direct and batch quotes, automatic collection, replacement
quotes that include a new root, sponsored deposits and the maker's disclosed RFQ network
charge. A wallet limit is separate from the relayer's own signing and profit checks.

The candidate uses a 30% maximum service markup on the wallet's gas allowance and no
additional fixed profit allowance. That ceiling is a proposed launch setting. The release
owner still needs to approve the fee policy. The wallet uses the current base fee with
one block of headroom, plus the priority fee. Batch quotes allow a second block of base
fee growth. For a sponsored deposit the allowance covers 800,000 gas, including permit
and adapter work. The expected charge uses the normal gas price. The signed maximum
can cover twice the next base fee plus one priority fee. Both charges must fit.

For a two-proof RFQ the wallet uses two transfer budgets. The [maker](../guides/MAKER.md#gas)
defaults to 11,200,000 gas and a 10% markup when gas pricing is enabled. An operator
can override either value. A quote with a missing or excessive network charge stays
out of the review screen. Other makers’ valid quotes remain eligible.

For token fees the wallet reads the chain's price feeds, the relayer's own lists for
[Ethereum](../../config/relay-oracles.ethereum.json) and [Base](../../config/relay-oracles.base.json),
at one block and requires fresh rounds. Withdrawals, conversions and sponsored deposits
pay in underlying units. Transfers, consolidations and the RFQ network charge use
position shares.
For an Aave fee in shares the wallet applies the pool's `previewDeposit` at that block.
A batch slot pays a share of its tier's measured route and one common root allowance,
plus its own fee-note or payout work. The same limit applies to every wait for a tier.

On Base the limit also allows what each transaction a charge pays for costs beyond its gas:
its L1 data fee and operator fee, read from Base's gas price oracle (`getL1FeeUpperBound`,
`getOperatorFee`) at the same block. A relayed transaction is allowed 131,072 unsigned bytes,
the 128 KiB that Geth and Reth accept into their mempools, and twice
that for a consolidation, which is two transactions, or an RFQ settlement, which carries two
proofs. An inline root commit is allowed 200 bytes, as the relayer prices it, and a batch
slot its share of the tier's measured settlement calldata with the planning headroom. A fee
note's claim share includes its claim's L1 and operator fees. These fees take the same 30%
markup, and a sponsored deposit's signed maximum does not double them. Base's suggested
priority fee is a floor below what blocks pay, so the wallet uses the tip the relayer charges:
the median of the last ten blocks' median rewards (the upper one of an even count, empty blocks
left out), or the node's suggestion when no block paid one. At the prices of 25 December 2026
(a 0.005 gwei base fee, a 0.00246 gwei tip and about 5.7 million wei of L1 fee per byte), a
relayer on the default settings quotes direct transfers, withdrawals and consolidations 24–27%
below the limit, and stays within it while the tip it read is up to nearly twice the wallet's.
The relayer accepts an `unsignedBytes` from 4,096 to 294,912 (default 98,304,
[SIMPLE_RELAYER.md](SIMPLE_RELAYER.md)). A relayer set above 131,072 or with a markup above 30%
can be refused.

The fee the person reviewed is the most a relayed action pays, on every chain. When the notes
an action spends are newer than every committed root, the review asks for the quote with the
inline commit priced in, so the proof needs no other. If the wallet must still ask again after
the review, the SDK refuses a quote that charges more (`RelayFeeRoseError`) before anything is
proved, and the wallet asks the person to review again. Collecting payments and combining
notes show each step's fee from a quote at review, quote each step again as it runs, and stop
before a step whose fee more than doubled, its replacement quote included.

### Batch settlement

A wallet may ask `/relay/quote` with `"route":"batch"` for a transfer or a withdrawal (payments, claims, reclaims, collects and withdrawals; never a swap or a combine). One answer holds a quote for every tier at every wait, and the wallet submits the one picked. The relayer queues the slot and settles it with others in one aggregated proof, only once their fees pay for the batch. The wallet picks a tier, 4, 8 or 16 (8 by default), and a wait window, 1 h, 4 h or 12 h. A slot's fee is its share of a batch of its tier, `ceil(cost(tier) / tier)`, so tier 16 is the cheapest, plus what its own payout adds (200,000 gas for an ERC-20 withdrawal, 300,000 more out of Aave), its fee note's claim share and `batch.marginBps` (default 1000, which is 10%), at the start price: the next block's base fee raised by 12.5%, one block of its fastest rise, plus the tip. `cost(n)` is the four-transaction route's gas: the measured `batch` row of `config/measured-gas.json` less its rows, with the 15% measured-gas allowance (else 15,960,000), plus `279,208 · n` and one `commitRoot` allowance. A batch quote lasts its window. A Sepolia `test-subsidy` relayer prices and judges batches at Ethereum mainnet's gas, as it does direct sends. `GET /relay/batch` reports the queue: how many slots wait, how much of the next batch their fees cover, the gas price against its 30-day median, the batch in flight, and for each tier and window the chance a slot sent now settles in time. Wire, statuses and settings: [Batch route](../../intent-service-rs/README.md#batch-route).

What the relayer guarantees, and where it does not:

- **A fresh root is committed at once.** A `newRoot` slot proves against the pool's current root, which only stays committable until the next note lands. Admission sends nothing; at its next block the engine sends `commitRoot` from the executor, once per root for all the slots proved against it, and such a slot joins no batch until the pool knows its root. Other activity on the pool afterwards no longer affects it. Only a note landing between admission and the commit's block releases the slot (`root_changed`). The commit costs about 1,030,000 gas. The slot's quote priced it in full, but the relayer pays it up front: a slot that is never settled (spent elsewhere, too few slots to pay for a batch before its deadline) leaves it unpaid. The commit stays within the executor's gas price cap, `maxTransactionWei`, `dailyBudgetWei` and `rootCommitBudgetWei`, the day's budget for commits no settled slot has paid for. Once those leave no room for another, admission refuses `newRoot` slots (`service_at_capacity`) and the engine releases queued ones whose root it has not committed (`root_commit_budget`): a requester who never lets a slot settle can cost the relayer no more than that budget a day. The log names the commit on each slot that ends (`rootCommit`). Apart from this commit, a slot that is not chosen costs nothing.
- **A batch starts only at a profit.** It starts only when its live slots' fees cover the whole route with the margin at the start price, after a check that every token payout would succeed, and its slots must still have the longest aggregation and four blocks before their deadlines. A covered batch starts when it is full, when a slot would otherwise miss its deadline, after two blocks in which no slot joined (so one wallet's several sends share a batch), or once its oldest slot has waited `batch.targetWaitSeconds` (default 1200). To save a slot about to miss its deadline, the thinner `batch.urgentMarginBps` (default 200) is enough, and that batch is signed within it. Slots about to miss their deadlines are taken first, then by fee value, then first admitted. Admission requires a deadline at least `aggregateTimeoutSeconds` + 48 s + 300 s away, so a slot is never admitted only to be released at the next block.
- **Batch ETH withdrawals.** For a recipient with code, including a delegated account, the relayer simulates the net payment from the pool with the batch’s 50,000 gas allowance. It checks again before each batch transaction, including a fresh redemption preview for Aave. A failed simulation at admission returns `invalid` with `payout_refused`. State can still change after a check. If the payment fails on chain, the pool credits the recipient in `pending`.
- **Never signed past what the fees pay.** Before each of its four transactions the relayer checks again which slots are still live and pay out, simulates the transaction and signs it with a fee cap at which everything the batch has spent (from the receipts) and may still spend stays within the live fees. A fee raise is sent only within that cap. If gas rises above it the batch waits; spending more is allowed only in the last block the slots' deadlines leave, and only up to the cap at which the live fees still cover what is left. That makes the smallest loss once the batch can no longer be paid for in full, and it happens only if the batch pays on average more than about 24% over the base fee it started at (12.5% start buffer times the 10% margin) or owners spend their notes directly after it started. `settle` is then costed by its own simulated gas, so a client spending its note after `certify` loses its own fee and does not sink the batch.
- **What can be lost.** What was mined before a batch was abandoned: a batch is abandoned (its slots `released`, `not_covered` or `settlement_failed`) only when the live fees cannot pay even for what is left before the deadlines. Before its first transaction a batch returns its slots to the queue instead. A first transaction stuck below the price for ten minutes, or any transaction whose slots' deadlines have passed, is replaced by a zero-value transfer from the batch signer to itself (21,000 gas, the one cost no slot pays for) so its nonce is free again. Batch transactions come from the batch signer, a key derived from the executor's with its own nonce, which the executor tops up; a batch transaction waiting in the mempool never holds up a direct send.
- **Settled slots are read from the chain.** A slot settled when its notes were spent into its own outputs (a `SealPool.Transact` with its nullifiers and commitments), whoever sent the transaction: once a batch is certified, anyone may redeem it. The relayer saves `settle`'s receipt before finishing any slot, keeps every settled slot's fee note and memo (a restart records the same again), and marks a slot `skipped` only when its notes were spent otherwise. A transaction counts for a step only when its calldata is that step's, with `confirmations` blocks on it; a nonce taken by another transaction counts only once no receipt shows for two blocks.
- **Released slots may still settle.** A slot released after its batch was certified can still be settled by anyone with that batch until its notes are spent or its deadline passes. The relayer watches such slots for an hour past their deadlines and reports one that lands as `settled`, with its fee note; a wallet that proves again on the direct route spends the same notes, so only one of the two lands.
- **Aggregation failures.** A failed `seal-stark aggregate` returns the slots to the queue; `seal-stark batch-check` is run again on each, a slot whose proof no longer checks out is released (`invalid_proof`), and a slot is released (`aggregation_failed`) after two failures of a batch holding it.
- **Known limits.** There is no per-requester cap: submissions carry no identity, so a cap would only invite new keys. What bounds griefing is that each slot holds its own notes (no two slots share a nullifier) and spending them out from under a batch costs the owner a direct spend, more gas than the share of the batch it denies. A batch's slots can still be denied their settlement by owners spending their notes; the batch then settles the rest, at the smallest loss if their fees no longer cover it.
- **Where it runs.** Only on Ethereum mainnet, Sepolia and local forks (chain ids 1, 11155111, 31337, 31338 and 31339), whose 12-second blocks the engine counts on and where no L1 data or operator fee applies, with `batchSettlement` configured and named by the pool as its `rootVerifier`, `seal-stark` installed and [`root16.key` matching the relayer build](../../intent-service-rs/README.md#batch-route), and one open batch per executor at a time (a PostgreSQL unique index refuses a second). While the prover runs, at the lowest priority, the engine keeps expiring slots and reporting the queue.

### Memos, history and quotes

These bound what one client can make the relayer hold, without stopping anyone else.

- **Pool history.** `/history/logs` keeps at most 250,000 finalized logs. If another block would exceed the cap, the pages stop at the last complete checkpoint (`through`). The wallet reads later blocks from its RPC and `/relay/checks` reports `history.delayed`. The relayer continues indexing memo hashes from finalized `Transact` and `Consolidate` events. The index uses about 100 bytes per memo and rebuilds from the deployment block on restart. Ethereum and Base refuse to start without the deployment block (`deploymentBlock`).
- **Memo uploads.** One client may have 32 unconfirmed uploads. Onion clients that share one identity have 256 together. Further uploads return `429` until earlier ones are backed or expire. When 1,000 uploads are waiting, a new upload displaces the oldest. Memos from transactions the relayer mined are exempt from these upload limits. They still count towards the storage limit. A waiting memo has an hour, from its upload or from the receipt, for an event to bind it. The relayer checks waiting memos against the index every five seconds, including receipts that arrive after their events. Every five minutes it deletes those whose hour ended, against the time of the last finalized block the index has read, and only while the index is current: it has read up to the finalized block since the start and its last read succeeded. A restart, a failed read or a first read from the deployment block that takes longer than an hour therefore deletes no memo whose event is still to be indexed. A memo stored again after its hour gets another hour. [Migration 030](../../intent-service-rs/migrations/030_memo_store.sql) adds the `relayed` column on startup.
- **RFQ quotes.** A quote holds none of the maker's notes, so quotes that are never accepted cannot lock the maker. The maker checks its rails against the trades in flight and takes the notes when a taker accepts, under one lock: the first acceptance wins, and a taker who comes second gets `429 busy` and may accept again before `validUntil` or ask for a new quote. `rails.maxOpenQuotes` counts each client's unaccepted quotes. `rails.maxQuotedShareBps` is deprecated and ignored: a maker configuration that still sets it loads, and the relayer logs `maker setting ignored` once at startup. Remove it when convenient.

### Submission failures and account recovery

Direct execution needs at least 24 seconds left on the signed deadline, measured against both the local clock and the verified block timestamp. A new submission that misses either cutoff returns HTTP 422 with `invalid_intent` and no acceptance receipt. An already queued unsigned submission that misses the cutoff on reevaluation keeps its journal entry with terminal reason `expired` and releases the reserved inputs. A late receipt for an earlier broadcast can still confirm it.

HTTP 202 acknowledges a durable intent, not a confirmed transaction. Broadcast or deferred-database failures after local journal persistence return the saved state; exact retries reuse the original ciphertext, signed bytes and nonce. Simulation mode finishes as terminal `simulation_complete` rather than reserving notes indefinitely. Status includes `executionState` and an optional `reason` for deferred policy decisions and retry failures. Saved intents that fail simulation during a retry become terminal rejections; temporary RPC or deployment failures remain queued with a safe error code.

Submission errors return JSON `error` codes: `invalid_intent`, `simulation_failed` (with an allowlisted contract-error `reason`), `submission_conflict`, `rpc_unavailable`, `deployment_unavailable`, `recovery_storage_unavailable`, `service_at_capacity`, `admission_unavailable`, or `inputs_reserved` (HTTP 409: another pending action already reserves these notes). HTTP 504 returns `execution_response_timeout`; work may still finish, so reconcile the saved request. Provider text, credentials, transaction data and private openings are never returned.

The UI archives terminal rejected jobs and unlocks their input notes. Refresh checks canonical inclusion and competing spends before releasing expired jobs, even if the service is offline. Lost responses and temporary outages retain the exact saved submission for status/retry; prepared account recovery data does not imply that a note was spent or an output minted.

## Configure deposit screening

The relayer starts with screening off. From the relayer checkout, set the operator override and restart the service with its usual environment. Use `true` to enable it, `false` to disable it, or `default` to restore the release default.

```sh
./intent-service-rs/target/release/seal-intent-service --env .env set depositScreening=true
```

The web frontend has an independent opt-in. For any host, including Vercel production, set `VITE_DEPOSIT_SCREENING=true` in both the web build and the API function environment to enable it. Rebuild the frontend and deploy it together with the function after changing the setting. With the variable unset or set to `false`, the browser makes no list requests. A disabled function returns HTTP 204 on GET without contacting the source.

The release hook reads this flag from the web project’s production settings when it builds the frontend. The invoking shell cannot opt the project in. Install the reviewed hook with `just hooks` after fetching the merged commit. The hosted build records its choice in `/.well-known/seal-build-inputs.json`. A static IPFS build has no list endpoint of its own. Leave screening disabled for a static mirror.

Enabled frontends load the list on demand. The first request after expiration refreshes it. The browser downloads the compact list from its own origin and checks addresses locally. A relayer that opts in separately fetches at startup and daily.

Both refreshers resolve the `v1` branch of `dawsbot/eth-labels` and read the account and token exports at that same commit. Each replaces its index only after both files validate. An unchanged revision renews the index. On a failed refresh each component keeps its last verified list, regardless of age. A screened browser waits for a list before deposit review. A relayer with screening enabled and no cached list accepts deposits until its first successful refresh. The running relayer retries after a minute, and the web app retries on subsequent requests after a minute. See [Deposit address screening](../guides/DEPOSIT.md#deposit-address-screening) for exact coverage.
