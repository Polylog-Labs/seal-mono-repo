# SEAL CLI

`seal` manages a private account on the hash-based [SealPool](../docs/hash-based/SPEC.md). The 24 recovery words derive the account keys. The CLI uses these keys and the pool's logs to recover deposits and outputs with recovery hints. **Keep the wallet file and its key or a current encrypted account export as well.** Incoming RFQ payments and other [records kept off chain](#leave-without-the-app) need that additional state. The CLI makes proofs locally with `seal-client` and checks them with `seal_core::verify` before submission.

## Build and configure

```sh
cargo +1.94.1 build --release --locked --manifest-path seal-cli/Cargo.toml
export SEAL_CONFIG=/path/to/deployment.json
export SEAL_KEY_FILE=/path/to/private-key-file
export SEAL_DB=/path/to/seal-wallet.json
seal-cli/target/release/seal --help
```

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
seal account new                  # new words, printed once; --words-out FILE writes them to a new file instead
seal account import --words       # the words from standard input (a terminal asks for them)
seal --words-file printout.pdf account import --words    # the app's recovery PDF, or a text file of the words
```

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

Amounts are integer base units; positions are ids (`token | mode << 160`, printed as 32-byte hex), a token address for its idle position, `eth`, or `TOKEN:aave`. Commands that send review by default and need `--execute`. Use `--json` for the envelope `{"schemaVersion":1,"ok":true,"data":…}` or `{"schemaVersion":1,"ok":false,"error":{"code","message"}}`.

| Workflow          | Commands                                                                                                                                                                        |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Account           | `account new`, `account import --words`, `account address`, `account export FILE`, `account import FILE`                                                                        |
| Pool              | `positions`, `balance`, `sync`                                                                                                                                                  |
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
- `intent create` proves the sale bound to the IntentAdapter's terms (credit to `credit.rho` of the action, found by the rebuild) and sends nothing. `intent quote` and `intent fill` need no account. `intent cancel` spends one of the intent's notes in a transfer to the account, so its proof can never run.
- `rfq precommitment` prints a precommitment the counterparty pays; `rfq leg` proves a leg bound to `RfqAdapter.tradeHash` with the adapter as executor and prints the ABI-encoded `Leg` (`data`), its notes stay reserved until the deadline. With `--counterparty-root`, the root of a counterparty leg proved first, it names that root when it holds the leg's notes: the maker's leg runs first in `RfqAdapter.settle`, so a taker's leg against the pool's current root is committed inline instead of left behind.
- Add `--receive POSITION SHARES PRECOMMITMENT` to `rfq leg` to save the expected incoming note in the same encrypted wallet before returning the proof. Use a precommitment from `rfq precommitment` for that position. Check the returned decimal commitment (`receives`) against the quote before submitting a pair. Sync counts only payments in the pool, including after a restart. Keep the wallet file backed up. For a leg made without this option, use `rfq receive` to record the payment manually.
- `--raw-keys` opens the account of `SEAL_FEE_SPEND_KEY` (eight canonical KoalaBear elements, comma-separated) and sends with `--key-file` or `SEAL_SENDER_PRIVATE_KEY`. A fee ledger is `{"notes":[{"position","shares","blind":[7 elements]}]}`, notes at `out(TAG_PRE ‖ pk ‖ blind)` of that key. Its notes are only in its wallet file.

## Leave without the app

With this repository, an RPC URL, the 24 words and an Ethereum key that pays gas:

```sh
seal account import --words
seal exit --to <your address> --dry-run
seal exit --to <your address>
```

The import reads every pool log from the deployment block by the pool's address only and rebuilds the account (deposits by their hints, every action's outputs and credits by its hint). `exit` claims received payments, consolidates each position down to two notes and withdraws them to `--to`.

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
```

The Anvil suite (`tests/anvil.rs`) deploys the hash-based verifiers, hasher, `SealPool` and its adapters from `seal-pool/packages/contracts/out` (`just build-contracts`; or `SEAL_TEST_FOUNDRY_OUT`) on a fresh Anvil (`SEAL_TEST_ANVIL` overrides the binary) and drives the CLI binary: deposits, a pending payment claimed and withdrawn, a payment reclaimed after seven days, a consolidation, an account rebuilt from its words, an RFQ pair settled through the adapter, intents filled and cancelled, a conversion, a payment link, a direct payment and a raw-key fee account.

## License

MIT ([LICENSE](LICENSE)). The hash-based crates it uses are MIT OR Apache-2.0. See [LICENSES.md](../LICENSES.md).
