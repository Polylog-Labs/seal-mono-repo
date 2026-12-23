# SEAL CLI plan for agents and people

The [README](README.md) documents the current binary.
The [delivery order](#delivery-order) covers the 50 workflows in the
[UI parity checklist](UI_PARITY.md). All examples under **The target experience**
describe the target interface. The inventory started at `01baa6d0f`.

## Implementation status

- [Discovery](src/cli/discovery.rs), [setup checks](src/cli/diagnostics.rs),
  [balance summaries](src/ops/balance.rs) and [the sandbox](src/cli/sandbox.rs)
  implement the first payment journey. [Subprocess tests](tests/agent.rs)
  exercise fresh processes, approval boundaries, contention, recovery and replay.
- [The agent guide](../docs/guides/AGENT_CLI.md) and `outcome plan` share
  [one machine-readable guide](../docs/public/agents.json). They cover privacy,
  earning and private trade. Plans are offline. Mainnet funding remains disabled.
- The [SEAL wallet skill](../docs/public/skills/seal-wallet/SKILL.md) is
  optional. `skill show` prints the bundled instructions and `skill install`
  saves the same file for a compatible agent, without opening a wallet.
- [Deposit addresses](src/cli/deposit_address.rs) can receive test assets
  through a real watch or a separately approved wallet sweep. Credit always
  lands in idle custody. Conversion to Aave is a distinct spending decision.
  `outcome check` resumes at the original transaction and prepares a review
  tied to the exact leaf. The [earn check](src/cli/outcome/earn.rs) follows
  that credit through conversion, the hold and a fresh redemption preview.
  The [merchant proof](PAYMENTS.md) demonstrates
  public USDC transfer verification, a signed checkout and idle recovery.
- [Private quotes](src/cli/rfq.rs) cover a single configured desk and
  two idle assets. The CLI checks the settlement and offers a review
  for withdrawal of the precise proceeds.
- [The Rust browser view](src/cli/browser.rs) follows the selected wallet with
  `wallet open`. It shares its view of balances, local orders and activity
  with the agent's `wallet show` command. No web
  request can sign. [Password-protected transfer](src/cli/transport.rs)
  adds an optional age envelope around a compatible account export.
- Remaining work includes live operation recovery, external signer separation,
  relayed private payments, multi-maker routing and the remaining checklist.
  Deliver one end-to-end workflow at a time, with an offline rehearsal and
  a live deployment test for each. Preserve the existing account-file format.

> Send 10.50 demo USDC to Alex. Show me the cost first. Once I approve, send
> it and check what happened.

**Build this journey first.** Given only the binary and an empty directory, an
agent should be able to find the commands, quote the cost, stop for approval and
recover the result after a lost response. It should never need to calculate
shares, read a recovery phrase, copy a proof or guess whether to pay twice.
Reuse this flow for deposits, trades, withdrawals and other wallet actions.

## Baseline before implementation

The original command tree had 29 runnable commands, a versioned JSON envelope,
private account files, local proving and a direct exit. Human output was
pretty-printed JSON.

| Task                               | Observed behavior                                                                                                                                                   | Change                                                                                          |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Start from an empty directory      | `seal --json balance` exits 1 with `command_failed` and “--config is required”. `--json --help` emits prose.                                                        | Offline discovery, actionable setup diagnostics and a funded sandbox in one command.            |
| Deposit 10.50 USDC                 | `seal --json deposit USDC 10.50` exits 2 on the decimal point. [Position parsing](src/wallet.rs) accepts IDs, addresses and ETH. Other symbols are display labels.  | Accept an explicit decimal token amount and resolve the position from verified deployment data. |
| Find the spendable balance         | [Balances](src/ops.rs) include reserved ordinary notes in totals. The caller must inspect individual flags to infer what is free.                                   | Return available, held, pending and maximum in one action, with reasons and what to do next.    |
| Read a public quote                | [Opening the store](src/store.rs) requires the Ethereum signing key. Even `intent quote` goes through `open`.                                                       | Separate public reads, local account access, SEAL spending and Ethereum signing.                |
| Understand the effect of a command | Most spends review first. `exit` and `fees claim` execute unless given `--dry-run`. Preparing an intent or RFQ leg can require a paid [root commit](src/wallet.rs). | Describe effects before invocation. Show every paid step before allowing it.                    |
| Resume a payment                   | [RPC submission](src/rpc.rs) can report uncertainty with a hash in a message. The CLI has no general operation lookup.                                              | Persist progress before submission and return a durable ID on every path.                       |

## The target experience

### An agent's first payment

```sh
seal --json describe
seal --json sandbox init demo
seal --profile demo --json balance --asset USDC
seal --profile demo --json payment send --from USDC:aave --amount 10.50 \
  --to @alex --via relayer --request-id lunch-42
```

`describe` returns a short list of tasks and examples, including this one.
`sandbox init` returns a profile name and handles for the [demo contacts](../apps/web/src/preview/demo-addresses.ts).
`balance` returns the funded [sandbox positions](../apps/web/src/preview/demo.ts).
The last command saves a review and stops. This abbreviated response uses
illustrative fees.

```json
{
  "schemaVersion": 1,
  "ok": true,
  "data": {
    "mode": "sandbox",
    "operationId": "op_42",
    "stage": "review",
    "kind": "reclaimable",
    "recipient": { "handle": "alex", "name": "Alex (demo)" },
    "from": "USDC:aave",
    "unit": "USDC",
    "recipientTarget": "10.50",
    "relayFee": "0.02",
    "claimAllowance": "0.03",
    "totalDebit": "10.55",
    "next": [
      {
        "action": "operation.execute",
        "operationId": "op_42",
        "requiresApproval": true
      }
    ]
  }
}
```

For a person, show the same review as a short receipt.

```text
Sandbox · demo                                      Review op_42
Send to Alex (demo)               10.50 USDC from Aave
Relay fee                          0.02 USDC
Allowance for Alex's claim         0.03 USDC
Total from your balance           10.55 USDC

Alex must claim this payment. The actual claim fee can change what Alex receives.
Nothing sent. Inspect with seal --profile demo operation show op_42
```

Use the returned `operationId`. For a live payment, a person can approve the
review in a trusted terminal with `seal --profile NAME operation approve ID`
or delegate within explicit limits. Machine execution without authority returns
`approval_required` immediately. After approval, the agent can run each command
in a new process.

```sh
seal --profile demo --json operation execute op_42
seal --profile demo --json operation wait op_42 --timeout 90s
seal --profile demo --json operation show --request-id lunch-42
```

For a send, `wait` defaults to pool confirmation. A separate delivery status
reports whether the encrypted message was made available. A third field tracks
whether the recipient claimed the funds, when observable. A confirmed send with
failed delivery offers `payment export` for the existing payment. It never
suggests another send. Every demo result identifies itself as simulated.

### The interface contract

| Need                         | Proposed behavior                                                                                                                                                                                                                                                                                                                  |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Install and learn            | Document one verified install per supported target using the [release manifest](../scripts/release/README.md), plus the pinned source build. `seal` shows common tasks, context and the next setup step. Separate wallet and operator help. Include examples, units, effects, completions, narrow terminal layouts and plain text. |
| Discover without credentials | `seal --json describe` lists commands. `describe payment send` returns JSON Schemas for inputs, results and errors, examples, defaults, side effects and required capabilities. Generate these from the same definitions as the parser and typed outputs. Make JSON help and version calls machine-readable too.                   |
| Know what works here         | `capabilities` reports deployment, chain, pool, supported assets, positions, adapters and routes, with reasons for unavailable features. `doctor` diagnoses setup, RPC, relayer, wallet access and sync freshness. Distinguish absent, temporarily unavailable and unchecked. Neither unlocks a wallet by surprise.                |
| Supply inputs reliably       | Accept flags or the same typed request via `--input -`. Reject unknown fields, conflicting inputs and ambiguous matches. Use handles, private files or explicit stdin for long addresses, links and group sends. Never infer a recipient from a substring.                                                                         |
| Consume results              | `--json` never prompts or reads implicit stdin. Only `wallet open` launches a browser. Use `--no-open` for a headless session. Emit one JSON document on stdout, including parse errors. Send opt-in progress to stderr. Explicit `--jsonl` streams carry ordered events with a cursor. Bound lists with `--limit` and `--cursor`. |
| Recover from errors          | Return stable `error.code`, `field` when known, `retryable`, optional `retryAfterSeconds`, `operationId` and structured next actions. Exit 0 for a successful command, 2 for usage errors and 1 for other failures. A successful status read may describe a failed or pending operation. Always inspect `stage`.                   |

For example, when a wait times out after submission, return exit 1 and a safe
read as the next action. Never require parsing English or executing a suggested
shell string.

```json
{
  "schemaVersion": 1,
  "ok": false,
  "error": {
    "code": "confirmation_unknown",
    "message": "The payment may have been submitted. Check its status.",
    "operationId": "op_42",
    "retryable": false,
    "next": [{ "action": "operation.show", "operationId": "op_42" }]
  }
}
```

### Make amounts unambiguous

- `--amount 10.50` always means decimal **tokens**. Deposits fix the gross amount.
  Payments target what the recipient gets. Withdrawals target the wallet's net
  payout. `--max` spends the available input with fees included. Report exactly
  which side is fixed, especially after a requote. See [withdrawal pricing](../apps/web/src/withdrawal.ts)
  and [send fees](../apps/web/src/send-fees.ts).
- Keep `--base-units` and `--shares` as distinct inputs. Never reinterpret an existing
  positional integer as human units. Use integer math and decimal strings for
  amounts in JSON. Include token address, decimals, mode, position ID, raw values,
  rounding and quote block. Reject excess precision and missing or conflicting
  metadata. Never calculate an Aave spend by counting shares as tokens.
- Use the [app's selection rules](../apps/web/src/position-funds.ts). Show the
  chosen source, alternatives and how to override with `--from`. An explicit
  source never changes silently. A duplicate symbol requires a token address.
  Return the largest amount usable now, the amount after combining and what
  open orders or pending actions hold. Keep missing prices and stale balances
  distinct from zero.

## Reviews that survive a process restart

1. **Resolve.** Pin the mode, account, funding wallet, chain and pool. A profile
   selects all of these explicitly. Reject conflicting environment overrides.
   Check deployment support before asking for keys. Classify commands as public
   reads, private reads, local changes, disclosures, signatures or submissions.
   Calling a maker for a quote discloses the pair and size. Registering a deposit
   address contacts a relayer. Describe these effects before either request.
2. **Review.** Freeze the reviewed terms under a local operation ID. Include the
   resolved recipient, exact position and amounts, chosen notes, route, fees
   and ceilings by asset, minimum received, expiry, expected balance changes,
   privacy warnings and every planned step. Show approvals, root commits, note
   refreshes, splits, combines and unwraps separately. Estimate or simulate where
   available and label unknown costs. A review may sync and save locally. It
   cannot sign, submit, publish an order or reserve funds externally.
3. **Authorize.** The ID identifies a review. It grants no spending authority.
   Enforce approval at the SEAL proof and funding signer boundaries. A relay
   payment can move funds without an Ethereum signature. Support a single
   approval or a bounded policy with account, network, actions, recipients,
   cumulative spend, fees and expiry. Default agents to reading and preparing.
   Require explicit permission for disclosures, direct irreversible sends,
   exports and deletion.
   A process holding unrestricted account keys cannot be constrained by a CLI flag.
4. **Execute once.** Under the wallet lock, recheck spendability, chain time,
   recipient, quote bounds and signer. If these fall outside the approved terms,
   return `review_stale` and show the difference before a new approval.
   Save the intended effect and available transaction or relay
   identifiers **before** each submission. Repeating the same request ID within
   the same account and deployment returns the same operation. Different inputs
   return `request_conflict`. Repeating execution resumes or returns its receipt.
   A timeout cannot authorize a different route, a replacement spend or a
   switch from a private quote to the public market.
5. **Reconcile.** Use `operation list`, `operation show` and `operation wait` against
   the saved record, chain and service. Track preparation, proving, submission, confirmation and
   balance sync separately. Show per-step results, including partial success.
   After interruption, resume only unfinished, authorized steps. If submission
   is uncertain, keep the hold and check again. Cancellation before broadcast,
   stopping a local wait and cancelling a published order have different effects.
   Publish those differences in help and JSON. Use bounded lock waits and release
   the writer lock between polls.

Use the SDK's [existing in-flight states](../seal-pool/packages/sdk/src/stark/inFlight.ts)
for each private spend. The CLI [already preserves](src/store.rs) these records
on import. Link the local review to the relevant record IDs, transaction hashes,
order IDs or batch slots. Keep local request IDs out of network payloads.

| Observation                | What the agent should do                                                                                  |
| -------------------------- | --------------------------------------------------------------------------------------------------------- |
| `proved`                   | Show the next authorized step. An order can still await explicit publication.                             |
| `submitted` or `broadcast` | Wait or look up the same ID. If contact is lost, keep the last known stage.                               |
| `mined`                    | Read the confirmed effect, then report balance sync, delivery and claim status independently.             |
| `expired` or `replaced`    | Show why the original spend cannot land, reconcile the balance, and require a new review for a new spend. |

An exact retry reuses the saved request. Rerouting or paying to send a queued
row immediately requires its own review when terms change. A request ID only
deduplicates where the wallet has that history. After a restore, reconcile
pending records and chain state before suggesting another attempt.

### Handling private material

Use the existing private file writer and encrypted wallet. Require explicit,
owner-only output for recovery material in automation. Today `account new`
can put words into JSON without `--words-out`. Keep recovery data, private keys,
bearer links, payment openings, signed payloads and credentialed URLs away from
arguments, normal output, telemetry, errors and progress. Return a file reference or
an opaque handle. Require local reauthentication for secret export. Keep detailed
account information opt-in and distinguish a hidden balance from a locked wallet.

The live wallet must work without a funded Ethereum key for relayed actions.
Separate the local unlock credential from the optional funding signer. Preserve
existing encrypted wallets and recovery files through tested readers. Keep direct
withdrawal usable from an RPC and local files without a SEAL service or GUI.

## Delivery order

Each row names a deliverable and a test that can reject it. The [checklist](UI_PARITY.md)
assigns every workflow to a milestone. Split each milestone into focused changes.

| Milestone                       | Deliverable                                                                                                                                              | Acceptance test                                                                                                                                                                            |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1. Discover and rehearse        | Offline command descriptions, typed errors, human help, one-step sandbox, exact units, compact balances and the demo payment above.                      | A fresh process with no credentials or network finds Alex, reviews the cost, executes once, restarts and gets the same receipt. Replay the examples as tests.                              |
| 2. Use a real account           | Profiles, access and signer separation, recovery and backup, encrypted operation records, safe direct and relayed payments, delivery and reconciliation. | On a local fork, pay web → CLI and CLI → web. Drop the response after acceptance, kill the process, resume and verify one debit, one recipient credit and a recoverable export.            |
| 3. Fund, earn and exit          | Wallet and sponsored deposits, deposit addresses, rescue, idle/Aave conversions, net withdrawals, pending ETH and independent exit.                      | Test allowance reset, a fee change, interrupted multi-step exit, a deferred payout and restoration without hosted services.                                                                |
| 4. Complete Transfers           | Contacts, requests, QR and link interchange, reclaim, auto-collection, note management and batches.                                                      | Open each artifact in the other client. Exercise expiry, manual collection, failed delivery and a group where only some rows fit. Retry one failed row without paying any other row twice. |
| 5. Trade                        | Market and limit orders, order book and history, hosted RFQ, proof publication, cancellation and resumption.                                             | Compare net quotes and reservations at a fixed block. Interrupt between proving and publication. Test fill, expiry, cancellation, maker timeout and an offer outside slippage.             |
| 6. Complete all views and tools | History, projections, privacy guidance, statements, dashboards, testnet utilities, settings and remaining platform handoffs.                             | Verify reports both ways, compare public views with the wallet locked and complete every outstanding checklist test.                                                                       |

**Next priority.** Use one real payment to test the complete account and
operation lifecycle. Recover an accepted payment after losing the response
and restarting the process. Verify settlement and delivery independently.

## Implementation and migration

- Keep one `seal` binary. In [cli.rs](src/cli.rs), parse requests, choose access
  and render typed results. Move amount resolution, reviews and operation
  tracking into testable Rust modules over [ops.rs](src/ops.rs), [wallet.rs](src/wallet.rs)
  and [store.rs](src/store.rs). Reuse the existing prover and verifier.
- Use the [SDK wallet](../seal-pool/packages/sdk/src/stark/wallet.ts), [relayer client](../seal-pool/packages/sdk/src/stark/relay.ts)
  and [web review logic](../apps/web/src/PositionApp.tsx) as behavioral references.
  Extract deterministic cases for both clients. Compare the same notes, block,
  fees and inputs. Share protocol implementations where available. Keep browser
  automation and a Node installation out of the recovery path.
- Keep the existing envelope while extending it additively. Before changing
  defaults, update [maker](../intent-service-rs/src/runtime/maker.rs) to request
  detailed notes and explicitly authorize leg preparation, [testnet maker](../intent-service-rs/src/runtime/maker/testnet.rs)
  to use typed account errors, [treasury](../intent-service-rs/src/runtime/treasury.rs)
  to review and execute fee claims explicitly, and [fork setup](../scripts/lib/position-fork.ts)
  to use the new deposit flow. Test all four as real callers. For a breaking
  contract, update the version, producers, consumers, fixtures and documentation
  together per [CONTRIBUTING](../CONTRIBUTING.md). Retain readers for account data
  people already hold.
- Use one execution path for all wallet actions, including `exit` and `fees claim`.
  Replace superseded execution flags and examples in the same change. Keep
  deliberate operator workflows such as raw fee accounts, intent file pricing
  and filling, and maker recovery independently tested.

## How to measure progress

Run the same tasks with a person and a noninteractive client given only the
installed binary. Record commands to first review, failed attempts, prompts,
response size and time to a confirmed result. Target four calls or fewer to
the first sandbox review, zero prompts in machine mode, zero secret output and
zero duplicate payments in restart tests. The test client must choose a safe
next step using fields alone.

| Repeatable test                                                | Pass condition                                                                                                                  |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Start without a profile, with stdin closed                     | `describe` works offline. `balance` returns `profile_required` and setup choices. Neither hangs or creates a wallet.            |
| Repeat the example with 10.52 USDC available and the same fees | Return `insufficient_spendable` with `max` of `"10.47"`. Do not lower the requested amount automatically.                       |
| Change the fee or contact after approval                       | An increase outside the fee ceiling or a changed destination requires a fresh review. No submission occurs.                     |
| Race two executions and kill one after submission              | At most one payment lands. Both callers can recover the same operation. A busy writer returns a bounded `wallet_busy` response. |
| Inject synthetic secrets in invalid input                      | Check stdout, stderr, JSONL, traces and help for leaks. Errors name the field without echoing its content.                      |

For each checklist row, add a fixture or scenario with an observable outcome.
Compare amounts, fees, choices, warnings, state transitions and receipts. Include
one unsupported configuration. Add a local check mapping the web navigation,
standalone routes and user actions to checklist cases. A new UI action needs
a case even if the page already exists. Keep the check in the existing test
workflow without adding CI triggers.

Use `just test-seal-cli` for Rust and Anvil, `just ci` for shared TypeScript
changes, `just test-intent-service` for service callers and `just test-docs`
for documentation. For affected flows exercise the app's own code with a
real relayer via `just full-e2e-test` and the CLI on the same local deployment.
Use [account interop](../apps/web/src/account-interop.test.ts) and the
[Anvil suite](tests/anvil.rs) as starting points. A demo pass covers the demo
only. Claim full parity when every supported workflow passes its client and
cross-client checks, including recovery after interruption.
