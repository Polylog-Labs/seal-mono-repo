# Plan: a steadier app–relayer connection and a relayer that serves more clients

Status: in progress. Landed: A1 and A2 (#325); B1, B2, the B3 pool size, the B5 health
and background-scan items, and the B0 metrics and load script (#326); split mode removed (#327). File
and line references are to `main` at `90b43409`, before these changes.

The app's connection to the relayer feels flaky. This plan covers two connected problems:

1. **Robustness.** The app treats short relayer hiccups as failures.
2. **Concurrency.** The relayer turns ordinary load into hiccups.

Each half makes the other worse, so the fixes are planned together.

## What we measured

Live Sepolia relayer `intent.sealpool.app`, commit `7885fc05`, one relayer commit behind `main`:

- **Latency.** `/healthz`, `/relay/health`, `/relay/info` and `/archive/health` each take about
  0.5 s. About 0.33 s of that is the TLS handshake and the rest is the round trip, so the service
  itself is fast when idle.
- **HTTP/1.1 only.** nginx serves HTTP/1.1 and no HTTP/2. A browser opens at most 6 connections to
  one host. The archive feed holds one for 25 s, RFQ messages hold one for 20 s, and status polls,
  quotes and badge checks queue behind them, more so with several tabs open.
- **RPC log range.** `seal_rpc_log_span_blocks 17`, and `seal_rpc_log_span_refused_blocks 18`. The
  RPC provider refuses `eth_getLogs` over 18 or more blocks, so 133 `eth_getLogs` calls were
  rejected since the last restart. Every log scan is split into 17-block pieces.
- **Retries.** `eth_feeHistory` retried 117 times out of 2,769 calls.

Nothing was failing at the moment of measurement. The problems below are in the code, and appear
under load or after one transient error.

## How a flake happens today

A typical spurious "intent service isn't responding":

1. **The slots fill.** The relayer has **8 global request slots** (`src/transport/api.rs:302`). It
   takes them with `try_acquire`, so when all are busy a request is refused with an instant 503,
   with no queueing (`api.rs:671`). A `/relay/submit` holds a slot for its whole handler, up to the
   45 s guard (`api.rs:678`). Status polls, `/relay/info`, quotes, metrics and archive reads all
   need a slot too.
2. **The engine is serial.** In `run` mode every submission is evaluated inside one engine task
   (`src/runtime/direct.rs:295-436`, `submit` at `:995-1083`). That task also runs the 15 s tick
   and the work done on each new block. One slow RPC round slows every submission, and submissions
   keep their slots longer.
3. **One failed poll ends the submission.** The app's live status loop polls every 2 s. One 503, 502
   or 504, one network error, or one RPC error from its own chain check throws out of the loop
   (`apps/web/src/position-relay.ts:486-533`, `:1252-1265`). The submission shows as failed while
   the relayer is still executing it.
4. **The client gives up before the server does.** The app's submit timeout is 30 s
   (`position-relay.ts:180`), but the server's own guard is 45 s. The server's 504
   `execution_response_timeout` ("still working, ask the status") is mapped to `RelayerDownError`
   (`position-relay.ts:184`).
5. **One slow check marks the relayer down.** The pool's `/relay/info` check has a 5 s timeout and
   caches a failure for 15 s (`apps/web/src/relayer-pool.ts:257-381`). One slow answer makes the
   next quote fail with `NoRelayerError`, while the 8 s badge check still says "Reachable".

Other ceilings make step 1 likely:

- a Postgres pool of **4** connections with a 5 s wait (`src/storage/db.rs:91`), shared by the API,
  the engine, the book sweep (16 concurrent tasks), backups and the solver;
- one RPC token bucket of **10 req/s, burst 20** (`src/transport/rpc.rs:251-271`). A quote costs
  about 6–12 RPCs, so the relayer manages roughly 1–2 quotes/s;
- **180 requests a minute per IP**, refused with a 429 that has no `Retry-After`
  (`api.rs:47, 530-544`), and a hard refusal of new clients once 4,096 addresses were seen that
  minute.

## Goals

- **No false failures.** A transient error (one refused poll, a slow `/relay/info`, a 504, a dropped
  connection) never turns a submission the relayer accepted into a failure on screen.
- **Honest states.** The app tells apart _reachable_, _busy_, _incompatible_ and _unreachable_, and
  says so in words.
- **Capacity.** Under a target load (proposed below; the owner sets the numbers), reads such as
  status, info, health and feed never receive a capacity 503.

Proposed target for one relayer on the current VPS: 500 open wallets, each polling status every
2 s (about 250 status reads/s), 20 quotes/s and 5 submissions/s. Server-side p99 for status reads
should stay under 100 ms, and no reads should be refused for capacity.

## Constraints

- **Walk-away.** Relayer operators run only `git pull` and `make run`. Every relayer change works
  with defaults and needs no new service, Docker image or manual step. nginx HTTP/2 is the one
  exception and is listed as an open question.
- **Greenfield.** Where the wire changes (error codes, `/relay/info` version), producer, consumers,
  fixtures (`relayer-wire.test.ts`) and docs change together, and the old readers go.
- **Money-moving changes are verified through the app's own code against the real relayer**, with
  `just full-e2e-test` or on live Sepolia, not only with a mocked relayer.

---

## Part A — App and SDK: survive transient errors

### A1. Status polling tolerates transient errors (largest user-visible fix)

In `resumePositionAction` and `resumePositionCollection` (`position-relay.ts:486-533`,
`:1252-1265`):

- **Relayer errors.** Catch `RelayerDownError`, network `TypeError`, 429, 502, 503 and 504 for each
  poll. Keep polling with backoff (2 s → 4 s → 8 s, capped, ±20 % jitter) until the existing
  deadline.
- **Chain errors.** An RPC error in `chainOutcome` / `wallet.onChain` (`:505`) counts as "unknown"
  for that round. It no longer throws.
- **Progress text.** While the relayer can't be reached, show "Connection to the intent service
  lost — still checking…" instead of failing.
- **Stall failover.** After _N_ seconds without a reachable relayer, trigger the existing stall
  failover too. It re-proves on the same checkpoint nullifier, which is already safe
  (`relayer-pool.ts:1035-1074`). Today only `RelayStalledError` triggers it.

### A2. A lost submit response means "check the status", not "down"

- **504 and timeouts.** Map the server's 504 `execution_response_timeout`, and a client-side
  timeout or network error on `POST /relay/submit`, to a new `RelaySubmitUncertainError`. On that
  error the app polls `/relay/status/{quoteId}`, then falls back to A1. The server deduplicates
  identical ciphertext (`validator.rs:154-167`), so re-sending the saved envelope stays safe.
- **Timeout alignment.** Set the submit timeout above the server guard: 50 s against 45 s.
  Quote and status reads keep shorter timeouts.

### A3. One relayer HTTP client

About ten fetch wrappers each have their own timeout and retry logic: `position-relay.ts`,
`rfqRelay.ts`, `intent.ts`, `exchange-deposit.ts`,
`account-backup-relayer.ts`, `transfer-delivery.ts`, `relayer-history.ts`, and the `/relay/info`
readers. Replace them with one `relayFetch` in the SDK (next to `admission.ts`). It gives:

- **Timeouts:** one timeout per kind of call (`read`, `quote`, `submit`, `longPoll`).
- **Retries:** it honours `Retry-After` on 429 and 503 with jitter, within the caller's deadline. It
  never retries a non-idempotent write, unless the server deduplicates that write.
- **Safe parsing:** a body that isn't JSON becomes a typed error, never a raw `SyntaxError`. This
  fixes `position-relay.ts:199` and `admission.ts:142`.
- **Typed errors** with the server's error code kept: `Unreachable`, `Busy{retryAfter}`,
  `Incompatible`, `Rejected{code}` and `Uncertain`. Today a 503 body is thrown away
  (`position-relay.ts:194-198`).

Remove the old wrappers in the same change.

### A4. One health source and four states

- **One module.** The badge (`RelayerStatus.tsx`, 8 s), the pool (`relayer-pool.ts`, 5 s),
  `relayer-preferences.ts` and the status page read `/relay/info` through one cached, single-flight
  module with one timeout, 8 s.
- **Down only after two failures.** A relayer counts as down after **two failures in a row**. A
  cached failure lasts 5 s, not 15 s.
- **States.** It reports _reachable_, _busy_ (503 capacity or 429), _incompatible_ (wrong chain,
  pool, key or protocol version) or _unreachable_. Today all of these show as "Offline".

### A5. Protocol version in `/relay/info`

Add `apiVersion` to `/relay/info`. The app refuses an unsupported version, shows "This relayer runs
an incompatible version", and fails over. This replaces the current inference from mode and
operations (`relayer-availability.ts:22-43`). Update the wire fixtures.

### A6. Polling hygiene

Use one shared polling helper:

- in-flight guard;
- jitter;
- pause while the tab is hidden;
- immediate refresh on `visibilitychange` and `online`.

Apply it to:

- the RelayerStatus badge (30 s);
- the order book (`use-intent-book.ts`, 15 s);
- the RFQ maker directory (`use-rfq-route.ts:162`). Its `setInterval` can overlap itself today.
- the status page (`StatusPage.tsx:236`).

Key effects on the relayer URL, not the `config` object. Today each `keepDiscovering` success
restarts the book and badge loops.

### A7. Unfinished actions keep being checked

Unfinished actions are re-checked only once, on mount (`PositionApp.tsx:1146-1167`). Instead,
re-check them every 60 s while any exist, and on `visibilitychange` and `online`.

### A8. Sponsored deposit saves its envelope first

Save the sponsored deposit's envelope durably before submitting (`sponsored-deposit.ts:487-499`),
as relayed actions already do.

### A9. Tests

**Unit tests** for each case that has none today:

- a failed status read in the middle of the poll;
- a submit timeout, then a successful status;
- a 504 `execution_response_timeout`;
- a 503 with `Retry-After`;
- a 428 whose body isn't JSON;
- health flapping.

**Fault-injection proxy.** A small Node proxy in `scripts/` sits between the app and a real local
relayer (`just full-e2e-test`). It drops, delays and 503s a set share of requests. A deposit, a
transfer and a withdrawal must complete through it.

---

## Part B — Relayer: more concurrent requests

### B0. Measure first

There is no load tooling in the repository today.

- **Load script.** Add `scripts/ops/relay-load.ts`, plain Node with no new dependencies. It replays a
  realistic mix against a local `make run` stack:

  - status polls;
  - `/relay/info`;
  - feed long-polls;
  - quotes;
  - a few submissions.

  It reports throughput, p50 and p99 latency, and the share of 429s and 503s.

- **Metrics.** Add to `/relay/metrics`:
  - slots in use, and refusals per slot class;
  - DB pool waits and timeouts;
  - engine queue depth and time per submission;
  - handler latency per route.

Record a baseline before B1 and re-run after each step.

### B1. Separate cheap reads from expensive work (largest capacity fix)

- **Slot classes.** Reads served from memory take no slot: `/relay/status/{id}` in `run` mode,
  `/relay/info`, `/relay/metrics` and `/archive/logs`. The per-client rate limit is enough for them.
  Quotes and submissions keep a write slot, and DB-backed reads get their own pool.
- **Queue briefly.** Wait up to about 2 s for a slot (`acquire` with a timeout) before refusing,
  instead of `try_acquire`.
- **Retry-After everywhere.** Every capacity 503 carries `Retry-After`.
- **Configurable.** Slot counts go in `Limits` (`config.rs:299-343`), with defaults sized from B0.
  Proposal: 32 write slots and 64 DB-read slots.

### B2. Rate limiter

- **Status polls budgeted separately.** A wallet polling one action every 2 s already uses 30 of its
  180 requests a minute. Several tabs or a shared NAT reach the limit.
- **Retry-After.** The per-client 429 (`api.rs:629-631`) carries `Retry-After`.
- **No refusal of new clients.** Replace the per-minute map, which runs O(n) `retain` on every request
  and refuses new clients after 4,096, with a token bucket per identity in a bounded LRU. New
  clients evict idle ones instead of being refused.

### B3. Postgres pool

- **Size.** `POOL_SIZE` becomes configurable, default 16. Raise the owned Postgres
  `max_connections` from 20 to about 64 (`runtime/postgres.rs:47`).
- **Separate pools.** Requests and background work get separate pools, so the book sweep (16
  concurrent tasks, `runtime/book.rs:36`) and backups cannot starve request handlers.
- **Batch the sweep.** The sweep's N+1 `book::close` becomes one batched update.

### B4. Engine: keep the actor, shrink what runs inside it

The single actor in `direct.rs` keeps nonce order and the journal consistent. Keep it, but move out
the work that doesn't need it:

- **Validate outside.** Simulation and validation (`evaluate`: decrypting the envelope, `eth_call`,
  `estimateGas`, access lists, balances) run in the request task, bounded by B1's slots. The actor
  receives only pre-validated work. It re-checks only what depends on its state: the nonce, the
  pending set and the block it was simulated at.
- **Incremental publish.** `publish()` rebuilds a status for every journal record under the
  `statuses` write lock after each loop iteration (`direct.rs:960-980`). It should update only the
  records that changed.
- **Off the async workers.** `Journal::commit` (serialize, AES-GCM, write, fsync;
  `storage/journal.rs:267-309`) moves to `spawn_blocking`, keeping its order. Commits that land
  together are grouped into one.
- **Bigger queue.** Raise the engine channel from 32 (`direct.rs:265`) and make it configurable.

This is the riskiest step because it moves money. It needs `just full-e2e-test` and a live Sepolia
run through the app, plus a concurrency test that sends many submissions at once and checks that
nonces stay gap-free.

### B5. RPC budget

- **Cache the head per block.** Cache `head()` (`eth_getBlockByNumber` + `eth_feeHistory`) per block,
  fed by the block watch. Today each quote calls it twice (`market.rs:271`, `quote.rs:772`), and
  every health compute calls it again.
- **Background priority.** History and archive log scans use `.background()`
  (`runtime/history.rs:24`, `runtime/archive.rs:47`), so they stop competing with users.
- **Single-flight health.** Only one `/relay/health` compute runs at a time
  (`transport/health.rs:115-124`).
- **Prices.** Release the price-cache `tokio::Mutex` before the HTTP fetch, and reuse one `reqwest`
  client (`domain/market.rs:42-51, 122-170`).
- **Optional fallback RPCs:** `SEAL_RPC_URLS`, tried in order. The default stays one URL.
- **Wider log ranges.** Ask the owner about a provider with a wider `eth_getLogs` range (the
  provider caps it at 17 blocks today).
- **Rate defaults.** Re-tune `SEAL_RPC_RATE` and `SEAL_RPC_BURST` from B0.

### B6. CPU work off the async workers

Move X-Wing envelope decryption and other crypto that measures above about 100 µs to
`spawn_blocking`. Proof verification for the order book already does this (`transport/book.rs:72`).

### B7. Split mode (worker and validator)

Only if split mode stays supported:

- **Locks in `admit()`.** Remove the global advisory lock and the one-quote-per-second `quote-global`
  limit (`migrations/002_admission.sql:61-81`).
- **Indexes.** Index the `expires` columns.
- **Transactions.** Stop holding the advisory-lock transaction across RPC and a second pool checkout
  (`runtime/worker.rs:1287-1363`).

Otherwise, remove split mode, following the greenfield rule.

---

## Order of work

| PR  | Contents                                                           | Risk   | Verify                                             |
| --- | ------------------------------------------------------------------ | ------ | -------------------------------------------------- |
| 1   | A1, A2, A9 unit tests: the app tolerates transient errors          | Low    | `just test-web`, live Sepolia transfer/withdraw    |
| 2   | B0 load script and metrics; baseline numbers                       | None   | Load run against local `make run`                  |
| 3   | B1, B2, B3 pool size, B5 health and background: relayer quick wins | Medium | `just test-intent-service`, load run, live Sepolia |
| 4   | A3, A4, A5 (`apiVersion` wire change), A6, A7, A8                  | Medium | All TS checks, Playwright relayer specs, live      |
| 5   | B4 engine restructuring                                            | High   | `just full-e2e-test`, concurrency test, live       |
| 6   | B5 head cache and RPC fallback, B6, B3 pool split, B7              | Medium | Load run, live                                     |
| 7   | A9 fault-injection proxy in the e2e run                            | Low    | Full flow through the proxy                        |

PR 1 alone should remove most of the flakiness people see. PRs 2 and 3 remove most of the
capacity refusals that cause it.

## Owner decisions

1. **HTTP/2 on nginx:** approved as a one-time VPS change. Add `http2` to the relayer's nginx site
   and record the step in `SETUP.md`.
2. **Target load:** approved: 500 open wallets, 20 quotes/s and 5 submissions/s per relayer, with
   status reads under 100 ms p99 and no capacity refusals for reads.
3. **RPC provider:** approved: move to a provider with wider `eth_getLogs` ranges, and add ordered
   fallback URLs (`SEAL_RPC_URLS`).
4. **Split mode:** remove it. Production, `make run`, `just dev-fork` and `just full-e2e-test` all use
   `run`; only `scripts/relayer/relayer.ts` starts `worker` and `inbox`. B7 is replaced by deleting
   the worker/validator/inbox entry points, their admission SQL and `scripts/relayer/relayer.ts`,
   in its own PR.
