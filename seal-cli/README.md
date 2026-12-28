# SEAL CLI

`seal` manages a private account on the hash-based [SealPool](../docs/hash-based/SPEC.md). The 24 recovery words derive the account keys. The CLI uses these keys and the pool's logs to recover deposits and outputs with recovery hints. **Keep the wallet file and its key or a current encrypted account export as well.** Incoming RFQ payments and other [records kept off chain](#leave-without-the-app) need that additional state. The CLI makes proofs locally with `seal-client` and checks them with `seal_core::verify` before submission.

## Start offline

Build from the repository root. The first four commands after the build need
no RPC, signing key or wallet. Funds in a sandbox are simulated.

```sh
cargo +1.94.1 build --release --locked --manifest-path seal-cli/Cargo.toml
export PATH="$PWD/seal-cli/target/release:$PATH"
seal --json describe
seal --json sandbox init demo
seal --profile demo --json balance --asset USDC
seal --profile demo --json payment send --from USDC:aave \
  --amount 10.50 --to @alex --request-id lunch-42
```

Show the owner the recipient, route, fees and total debit. Stop at review.
After approval, pass the returned operation ID to `seal --profile demo
--json operation execute ID`. If the reply is lost, use `seal --profile demo
--json operation show --request-id lunch-42`. Reusing a request ID with
different inputs is an error. The operation journal covers the sandbox only.
The local profiles live under `$SEAL_HOME/sandboxes` (default `~/.seal/sandboxes`).

`seal --json describe payment send` includes the sandbox input and output
schemas. Pass a single JSON object on standard input with `--input -`. Use
`seal --json describe COMMAND [SUBCOMMAND]` to discover flags, modes and
side effects. Omit `--json` for terminal output.

## Use SEAL with an agent

For one conversation, share the [guide](../docs/public/agents.json).
For repeated use, inspect the bundled [skill](../docs/public/skills/seal-wallet/SKILL.md).
Installation is optional and offline.

```sh
seal skill show
seal skill install
```

The default destination is `~/.agents/skills/seal-wallet/SKILL.md` for
Codex. Use `--dir PATH` to choose another agent's skills directory.
Installing instructions grants no wallet access. The agent still needs
permission to use the CLI. Try “Use `$seal-wallet` to plan shielding ETH
and withdrawing to a fresh address.” The agent can explain what the public
deposit and withdrawal reveal before you decide what to do.

## Watch the wallet in your browser

An agent can read a single snapshot with `seal --json wallet show`, or
`seal --profile demo --json wallet show` in the sandbox. It returns the
same balances and open orders as the browser, plus ten activity rows.
Add `--include-closed` for past orders or `--limit 0` to omit activity.
This command starts no server and leaves the live wallet file unchanged.

Open a second terminal. Select the same sandbox, or the same deployment,
signer and wallet file the agent uses. Run one of these commands.

```sh
seal --profile demo wallet open
seal wallet open
```

The Rust binary serves a read-only view with no JavaScript. It shows
balances by asset, idle and Aave positions,
held shares, saved orders, local RFQ reservations and recent activity. It
refreshes every four seconds. Expanding a detail pauses updates until you
resume. Local orders can be unpublished. An RFQ
reservation closing alone does not confirm a fill. Check the settlement and
the received balance too. The viewer never submits transactions or writes to
the live wallet. It uses the configured RPC to check the chain.

Keep the terminal open. The session listens on `127.0.0.1` for 30 minutes by
default. Change this with `--timeout 1h`. Ctrl+C stops the session. Closing a
tab only closes that view. The opening link works once. After it opens,
reload the current view or use Close to revoke access. Treat the opening
link as a viewing credential.
Never paste it into an agent chat, publish it or forward the port.

```sh
seal --json wallet open --no-open --url-file private-view.url --timeout 15m
```

`wallet open` explicitly requests a browser, even with `--json`. Use
`--no-open` to run headlessly. The process prints one readiness event and
stays in the foreground. `data.urlFile` names the new private file containing
the link. Read it only on this device. The server removes the unchanged file
on normal shutdown. No Node or frontend dev server is required.

## Plan from an existing wallet

The [agent guide](../docs/guides/AGENT_CLI.md) and the
[copyable instructions](../docs/public/agents.json) cover three goals.

```sh
seal --json outcome plan privacy --network base --asset USDC --amount 100 --wait 7d
seal --json outcome plan earn --network ethereum --asset USDC --amount 100 --wait 30d
seal --json outcome plan trade --network base --asset USDC --amount 100 --buy WETH
```

Plans are offline. The planner cannot fund mainnet deposits. A successful response with
`stage: "blocked"` means stop before funding. A planner never runs a timer,
requests a maker quote or initiates a transfer. See the [CLI rollout](UX_PLAN.md),
[UI coverage](UI_PARITY.md) and [merchant checkout proposal](PAYMENTS.md).

## Configure a deployment

```sh
export SEAL_CONFIG=/path/to/deployment.json
seal --json doctor --check-rpc
seal --json capabilities
seal --json positions
export SEAL_KEY_FILE=/path/to/private-key-file
export SEAL_DB=/path/to/seal-wallet.json
```

Check `data.rpc`, the chain ID, pool and assets. `doctor` can successfully
report a configuration problem. The public checks above, `intent quote` and
`intent fill` without `--execute` work without a signing key.

The deployment file names the chain and the pool:

```json
{
  "chainId": 31337,
  "rpcUrl": "http://127.0.0.1:8545",
  "sealPool": {
    "pool": "0x…",
    "fromBlock": 0,
    "intentAdapter": "0x…",
    "rfqAdapter": "0x…",
    "convertAdapter": "0x…"
  },
  "tokens": [{ "address": "0x…", "symbol": "USDC", "decimals": 6 }]
}
```

The CLI uses `tokens` for display labels. If a token has no entry there, the CLI also accepts a single matching `sealPool.positions` entry from the web deployment. Its ID, token address and mode must match the on-chain position. Labels never change the units used in a transaction.

The adapters are optional; the commands that need one say so. `SEAL_RPC_URL` overrides `rpcUrl`.

The key file holds a hex Ethereum signing key with owner-only permissions. It signs and pays for transactions and encrypts the wallet file; no account key derives from it.

```sh
seal --json account new --words-out FILE    # writes new recovery words to a new private file
seal account import --words       # interactive alternative for an existing account
seal --words-file printout.pdf account import --words    # the app's recovery PDF, or a text file of the words
```

In JSON mode or with redirected output, creating an account requires
`--words-out FILE`. For an unattended import, use `--words-file FILE` or
explicitly select private standard input with `--words-file -`. Keep all
recovery material out of agent transcripts.

## Receive test tokens from another wallet

On Sepolia or a supported local deployment, use the trusted web configuration
including `sealPool.depositAddressFactory` and `sealPool.depositAddressImplementation`.
Confirm the recovery backup before using `--recovery-verified`. For example,
with an owner-approved test account and a configured relayer, run

```sh
seal --json deposit-address review --asset USDC --amount 100 --recovery-verified
```

Review the address, index, gross amount, fee cap and relayer. With approval,
pass `data.next[0].args` to `seal --json` as an argument array. Registration
shares the terms with the relayer. Only an active watch and an empty address
yield a `fundingRequest` on this route. Verify its chain, token, destination,
amount and unsigned transaction with the owner. A separate wallet sends
**once**. Save its transaction hash and use the same address and index.

```sh
seal --json deposit-address status --asset USDC --address ADDRESS \
  --index INDEX --transfer TX_HASH --amount 100
seal --json balance --asset USDC --notes
```

Poll the original hash on `awaiting_transfer` or `awaiting_sweep`. Stop on
`needs_review`. A watch may refer to an earlier payment. `credited` includes
the exact recovered leaf, net shares and confirmations on the current chain.
A separate approved conversion can move available idle shares to Aave.

For a wallet-paid sweep use `review --via wallet`, skip registration and
use `status --chain-only`. Once funds arrive, `seal --json deposit-address
sweep --asset USDC --address ADDRESS --index INDEX` simulates a zero-fee
sweep. The owner must authorize the unsigned `sweepRequest.transaction`
separately and pay gas. See the [walkthrough](../docs/guides/AGENT_CLI.md).

## Resume from a deposit

Use the original address, index, wallet transfer hash and gross amount. Set
`COUNT` to your required number of confirmations of the **idle deposit**.

```sh
seal --json outcome check privacy --asset USDC --amount 100 --address ADDRESS \
  --index INDEX --transfer TX_HASH --confirmations COUNT --wait 7d
```

This reads the chain and the wallet. It does not register an address or
spend. While `holding`, the wait runs from the actual credit timestamp.
When `ready_for_review`, verify the destination and replace `DESTINATION` in
`data.next[0].args`. Preserve `--from-note LEAF:COMMITMENT` through review and
execution to use only this full credit. A new deposit of the same amount
cannot substitute for a spent or reserved note.

Use `earn` and `--wait 30d` for a separate conversion review. Repeat the
original check to follow the exact credit through conversion. Once confirmed,
`holding` counts from the conversion block. At `complete`, `data.conversion`
reports shares, principal and the change in redeemable assets, excluding gas.
The position remains open. For `trade`, replace `--wait 7d` with
`--buy WETH`. See the private quote workflow below.
No outcome starts a background worker or executes the next step.

## Trade through a private maker

On a supported test deployment, the CLI can trade idle assets with a
single configured desk. Start from the `outcome check trade` review to keep
the original deposit selected. An unavailable route stops at a handoff.
The CLI never substitutes a public order.

```sh
seal --json rfq makers
seal --json rfq quote --from USDC --buy WETH --amount 100 --from-note LEAF:COMMITMENT
seal --json rfq accept TRADE_HASH
seal --json rfq status TRADE_HASH --confirmations COUNT
```

These are separate reviews. Review the two-significant-digit sale bucket
and any remainder. Only with consent, repeat `rfq quote` with `--request
--review-id REVIEW_ID` to disclose the pair, amount and a fresh receive
precommitment. Save the resulting trade hash. Check the price independently,
including fees, expiry and potential root commit. With separate approval,
add `--min-receive MINIMUM --execute` to `rfq accept`. The minimum is in
decimal units of the asset received.

If submission is uncertain, poll `rfq status` with the original hash. Only
`settled` with the expected available note offers a withdrawal review.
Verify the fresh destination and retain the new `--from-note` through
execution. See the [step-by-step guide](../docs/guides/AGENT_CLI.md).

## Check a test invoice

For a new USDC invoice, reserve a unique deposit address and save the returned
`data.invoiceTerms` with the merchant order. Never accept terms from the payer.
The service can verify a public transfer with a deployment and RPC alone.

```sh
seal --json invoice verify --terms ORDER_FILE --transfer TX_HASH --confirmations COUNT
```

Only `confirmed: true` meets those terms. Bind the payer and order, record
each event once and protect fulfillment against repeated delivery. Verify
private credit separately with `deposit-address status`. See the
[payments design and fork test](PAYMENTS.md) for limits and trust boundaries.

## Move an encrypted account file to another device

The normal `seal-account` export is already encrypted under the account's
24 recovery words. Add a separate password for transit. In a terminal,
choose a long unique passphrase at the hidden prompt and confirm it.

```sh
seal account export backup.seal.age --password
```

For an existing account file from the app or CLI, wrap it offline instead.

```sh
seal account encrypt backup.seal --output backup.seal.age
```

Transfer **only the `.age` file**. Keep the password in a separate private
channel. Never include the recovery words, wallet database or signing key.
On the receiving device, select the same network and pool. Restore the same
account with `account import --words` if needed, then import the protected
file directly. This removes the password layer in memory.

```sh
seal account import backup.seal.age --password
```

To restore in the web app, first remove the transport password offline.
Use the resulting standard account file with your original recovery words.

```sh
seal account decrypt backup.seal.age --output restored.seal
```

These offline commands use the [age v1 binary format](https://age-encryption.org/v1)
with a passphrase. They preserve the exact bytes of the standard account
file and check the envelope. Import with the correct words authenticates the
account contents. Existing files are never replaced. Keep your original
backup until you have checked the restored balance and outstanding orders.
`account export` covers the selected pool. Use `account encrypt` on an
existing multi-pool export to preserve all entries.

Automation can use `--password-file FILE` (a private file, mode `0600` on
Unix) or `--password-file -` with an explicit pipe from a secret manager.
Use one nonempty UTF-8 line of up to 4,096 bytes. The option selects password
protection by itself. JSON mode never prompts. Never put a password in an
argument or log. A lost transport password cannot be reset.

## The wallet file

`--db` (default `seal-wallet.json`) holds one account on one pool. It is JSON with the state sealed by AES-256-GCM under `HKDF-SHA256(signing key, "seal.cli.wallet", "wallet|<chainId>|<pool>")`:

```json
{
  "format": "seal-cli-wallet",
  "stack": "hash-based",
  "chainId": 31337,
  "pool": "0x…",
  "nonce": "<base64>",
  "ciphertext": "<base64>"
}
```

The sealed state is the account's words (or a raw spending key), the pool's logs read so far and the block they end at, and what the words and the chain cannot rebuild: notes received from others or paid to precommitments the account handed out (with their blindings or pending openings), the request nonces behind those precommitments, payments sent to other keys (to reclaim them), intents and RFQ legs (whose notes stay reserved). `account export FILE` writes what the words cannot rebuild as an account file, the one the web app writes too ([Account State](../docs/protocol/ACCOUNT_STATE.md)): the account document with this pool's entry, sealed under the words' vault key `K("seal.root|vault")`. `account import FILE` merges this pool's entry of such a file, the app's or another wallet's of the same words, into the wallet file; a file holding only other pools changes nothing and says so (`"imported": false`).

## Commands

Use integer base units or shares with the pool commands. Sandbox sends,
outcome commands, deposit addresses and hosted maker quotes use decimal
token amounts. Positions are IDs (`token | mode << 160`, printed as 32-byte hex), a token address for
its idle position, `eth`, or `TOKEN:aave`.

Most sends review by default and need `--execute`. **Live `exit` and
`fees claim` submit by default.** Use `--dry-run` to preview them. Preparing
an `rfq leg` or executing `intent create` or `rfq accept` may pay for a root commit.
An uncertain live result needs reconciliation before retrying.
Use `--json` for the envelope `{"schemaVersion":1,"ok":true,"data":…}` or
`{"schemaVersion":1,"ok":false,"error":{"code":…,"message":…}}`.

| Workflow          | Commands                                                                                                                                                                        |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Discovery         | `describe`, `doctor`, `capabilities`, `skill show`, `skill install [--dir PATH]`                                                                                                |
| Wallet            | `wallet show [--include-closed] [--limit N]`, `wallet open [--timeout 30m]`                                                                                                     |
| Outcomes          | `outcome list`, `outcome plan`, `outcome check`                                                                                                                                 |
| Sandbox           | `sandbox init`, `sandbox advance`, `sandbox reset`, `operation list`, `operation show`, `operation execute`, `operation cancel`, `operation wait`                               |
| File transport    | `account export FILE --password`, `account import FILE --password`, `account encrypt FILE --output FILE.age`, `account decrypt FILE.age --output FILE`                          |
| Receiving         | `deposit-address review`, `deposit-address register`, `deposit-address status`, `deposit-address sweep`, `invoice verify`                                                       |
| Private trade     | `rfq makers`, `rfq quote`, `rfq accept`, `rfq status`                                                                                                                           |
| Account           | `account new`, `account import --words`, `account address`, `account export FILE`, `account import FILE`                                                                        |
| Pool              | `positions`, `balance`, `sync [--rescan]`                                                                                                                                       |
| Deposit, withdraw | `deposit POS AMOUNT [--min-shares]`, `withdraw POS SHARES [--recipient] [--min-assets]`, `convert POS POS:aave SHARES [--min-shares]`, `consolidate POS`                        |
| Payment           | `payment send POS SHARES SEAL-ADDRESS --output FILE [--direct]`, `payment import FILE`, `payment claim CM`, `payment reclaim CM`, `payment list`, `payment export CM FILE`      |
| Payment link      | `payment link POS SHARES --output FILE` (the holder imports and claims it)                                                                                                      |
| Intent            | `intent create SELL BUY SHARES --start-amount [--floor-amount] [--delay] [--duration] [--hold]`, `intent list`, `intent export`, `intent quote`, `intent fill`, `intent cancel` |
| RFQ               | `rfq precommitment --position`, `rfq leg`, `rfq receive`                                                                                                                        |
| Fee account       | `--raw-keys payment import --role fee LEDGER`, `--raw-keys fees claim --recipient ADDR [--position]…`                                                                           |
| Leave             | `exit --to ADDRESS [--dry-run]`                                                                                                                                                 |

- A spend picks one or two unreserved notes; when only more notes together hold the amount, it consolidates the largest eight first (one proof, `SealPool.consolidate`).
- Every proof is against a committed root (`RootCommitted`) over its notes; when none covers them the CLI sends `commitRoot()` first.
- `account address` prints the account's SEAL address (`paymentAddress`): `SEAL_` and 1,753 letters `A`–`Z`, `a`–`z`. It holds the account's key, its X-Wing viewing key and a 4-byte keccak256 checksum, and ends with a Luhn mod 52 check letter ([SPEC §4.13](../docs/hash-based/SPEC.md); vectors in `docs/public/spec/seal-address-vectors.json`). It holds no precommitment and is the same on every network. A mistyped or truncated address is refused with the check that failed.
- `payment send` pays a SEAL address. By default the payment is reclaimable: a pending note to the address's key, which the receiver claims (`payment claim`) and the sender reclaims once a root holding it is seven days old (`payment reclaim` commits one if needed and says when). With `--direct` it is final: an ordinary note to `out(TAG_PRE ‖ pk ‖ blind)` with the address's key and a blind drawn from OS randomness for this payment, in the receiver's balance with no claim, never reclaimable. Equal direct payments to one address get unrelated commitments; the sender knows the note's opening but not its nullifier. The direct memo (role 6) and the payment file carry the blind, and the receiver checks it rebuilds the precommitment with its own key. Either memo is sealed to the viewing key and travels in the payment file; only `keccak256(memo)` is on chain. The receiver imports the file (`payment import`).
- `payment import` checks the file against the account and the note commitment. With a words account it also checks any attached memo against the chain, pool, position, shares and precommitment. A memo that carries a blind or a pending opening must agree with the file. Older files can omit the memo or its opening. Raw-key accounts lack a viewing key and cannot check an encrypted attachment. Import alone does not confirm settlement. Check the on-chain result.
- A payment's file and its record in the wallet are written, and synced to disk, once its transaction is signed and before it is sent. If the answer to the broadcast or the receipt is lost, both stay and the payment may still land: `payment list` shows it as `unconfirmed`, with its transaction (`txHash`) and the time its proof expires (`expiresAt`, unix seconds), then as `expired` once it can no longer land, and drops the record a day later. Its inputs count in the balance until it lands. A new payment waits while one may still land, and the first payment command after one landed unseen says so once. A receipt reporting the transaction reverted keeps the file and the record too, since one RPC's answer can be wrong or undone by a reorganisation: `payment list` shows the payment as `reverted`, a new payment no longer waits for it, and its record goes a day after it expires unless it lands. A raw-key deposit saves its note's blinding the same way, and keeps it when a receipt reports a revert. A later sync adds the note once a `Deposit` log of the position holds its commitment, whichever transaction carried it, so a replacement sent with a higher fee counts too. The saved blinding becomes that note, or is dropped a day after a sync first found the deposit's nonce used by another transaction that landed.
- A sync saves new logs only when they hold every leaf the pool held at the block they end at (its `nextIndex()` there). It reads that count, and any other state it needs, at the head it just picked and before reading a log, so a node that keeps only recent state serves it, however long the logs take. Logs from a node behind the one that reported the head are read again, up to five times two seconds apart, and meanwhile the wallet keeps its earlier logs. `sync --rescan` reads every log again from the deployment block: it repairs a wallet file an earlier version saved short (`leaf N is missing from the saved logs`).
- `convert` and `intent create` bind their proofs to the adapter's action hash, `ConvertAdapter.convertHash` of the target position and the owner's precommitment or `IntentAdapter.intentHash` of the terms. The CLI computes it from the chain ID, the adapter and those values, as the adapter does, and never asks the RPC for it: an RPC that answers with the hash of another precommitment cannot take the conversion.
- `intent create` proves the sale bound to the IntentAdapter's terms (credit to `credit.rho` of the action, found by the rebuild) and sends nothing. `intent quote` and `intent fill` need no account. `intent cancel` spends one of the intent's notes in a transfer to the account, so its proof can never run.
- `rfq precommitment` prints a precommitment the counterparty pays; `rfq leg` proves a leg bound to `RfqAdapter.tradeHash` with the adapter as executor and prints the ABI-encoded `Leg` (`data`), its notes stay reserved until the deadline. With `--counterparty-root`, the root of a counterparty leg proved first, it names that root when it holds the leg's notes: the maker's leg runs first in `RfqAdapter.settle`, so a taker's leg against the pool's current root is committed inline instead of left behind.
- Add `--receive POSITION SHARES PRECOMMITMENT` to `rfq leg` to save the expected incoming note in the same encrypted wallet before returning the proof. Use a precommitment from `rfq precommitment` for that position. Check the returned decimal commitment (`receives`) against the quote before submitting a pair. Sync counts only payments in the pool, including after a restart. Keep the wallet file backed up. For a leg made without this option, use `rfq receive` to record the payment manually.
- `--raw-keys` opens the account of `SEAL_FEE_SPEND_KEY` (eight canonical KoalaBear elements, comma-separated) and sends with `--key-file` or `SEAL_SENDER_PRIVATE_KEY`. A fee ledger is `{"notes":[{"position","shares","blind":[7 elements]}]}`, notes at `out(TAG_PRE ‖ pk ‖ blind)` of that key. Its notes are only in its wallet file.
- `fees claim` withdraws each position in turn. A position whose consolidation or withdrawal reverts does not hold back the others; the command then fails, naming each position it did not withdraw and why, so that a caller such as the relayer tries again.

## Leave without the app

With this repository, an RPC URL, the 24 words and an Ethereum key that pays gas:

```sh
seal account import --words
seal exit --to <your address> --dry-run
seal exit --to <your address>
```

The import reads every pool log from the deployment block by the pool's address only and rebuilds the account (deposits by their hints, every action's outputs and credits by its hint). `exit` consolidates each position down to two notes and withdraws them to `--to`, then claims each received payment at its own leaf and withdraws what the claims credited. A position or payment whose transaction reverts, such as one in a paused market, is listed under `remaining` with the reason and the exit goes on; a transaction the RPC lost track of stops it. A received payment in ETH worth less than 3,000,000 gas at the current gas price, less than any claim uses, is left and listed with that reason. With `--dry-run`, `remaining` lists only what the exit would leave.

Limits: payments others sent you (the CLI reads them from their payment files, not from the relayer's memo store), direct payments to your address, notes paid to precommitments you handed out (RFQ legs) and pending payments you sent to another account's key are not in the words; keep the wallet file or an `account export`. Notes behind an open intent or a live RFQ leg stay reserved.

### Recover a maker payment

Stop the maker and preserve its private files before attempting recovery.
With the original CLI wallet and its signing key, use `seal balance` on the
original deployment. The CLI can recognize a payment saved with `rfq leg
--receive` once it appears in the pool.

For a portable backup, run `seal account export FILE` against that wallet
with a new private output path. The export must include the leg. A backup
taken before the leg was saved lacks its opening. Keep the words separate.
To rehearse recovery, select the same chain and pool, use a fresh wallet
path and supply the words privately.

```sh
seal --db restored.json account import --words
seal --json --db restored.json account import FILE
seal --db restored.json balance
```

Check that the file covered this pool (`data.imported` is true) and match the
position and shares against settled trades. Keep outstanding legs reserved.
Run only one writer against the inventory.

## Local verification

```sh
just install && just setup-contracts
just test-seal-cli        # builds the hash-based contracts, then fmt, clippy and the tests
just test-seal-payments-fork  # USDC push and signed authorization on a local Ethereum fork
just test-seal-payments-fork --browser  # also watch an agent trade in Chromium
just test-seal-payments-fork --trade    # private maker through fresh-address payout
```

The Anvil suite (`tests/anvil.rs`) deploys the hash-based verifiers, hasher, `SealPool` and its adapters from `seal-pool/packages/contracts/out` (`just build-contracts`; or `SEAL_TEST_FOUNDRY_OUT`) on a fresh Anvil (`SEAL_TEST_ANVIL` overrides the binary) and drives the CLI binary: deposits, a pending payment claimed and withdrawn, a payment reclaimed after seven days, a consolidation, an account rebuilt from its words, an RFQ pair settled through the adapter, intents filled and cancelled, a conversion, a payment link, a direct payment and a raw-key fee account.

## License

MIT ([LICENSE](LICENSE)). The hash-based crates it uses are MIT OR Apache-2.0. See [LICENSES.md](../LICENSES.md).
