# Account State & Recovery

A SEAL account is its 24 recovery words. With the words and the pool's logs, a wallet rebuilds every note the account made itself: deposits, change, consolidations and the outputs of its own actions (`docs/hash-based/SPEC.md`). Some things the words can't rebuild: a payment someone else sent, a precommitment the account handed out, a payment it sent to another key, an intent or RFQ leg it proved, an action whose proof is on its way. The **account document** holds exactly these, one entry per pool. The web app and `seal` (the CLI) write and read the same document, sealed the same way in the same **account file**, so either opens a file the other wrote with the same words.

Nothing of the pool's public history is in the document. The pool's commitment tree, its logs and the leaves a proof needs are kept apart, in the pool-history store, and downloaded again when lost. Each sync checks the newest kept block's hash: another hash drops the kept logs, while an RPC that has no such block yet is asked again and leaves them kept. Kept logs that don't give the pool's root are dropped and read again, and **Settings → Account and backup → Look for missing payments** reads them all again on demand.

## Keys

Every key below derives from the words ([Keys](KEYS.md)): `K(label) = HKDF-SHA-256(BIP39 seed, salt "seal.root", info label, 32 bytes)`.

| Key                      | Use                                                                                                               |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `K("seal.root\|vault")`  | AES-256-GCM key of the account file and of this device's vault                                                    |
| `K("seal.root\|backup")` | root of the relayer backup's slots and their encryption ([Keys](KEYS.md)) |

The account's ID, which names its storage on a device and its access record, is the last 20 bytes of `keccak256("seal.account.id|" ‖ viewing public key)`, where the viewing public key is the account's X-Wing key of `wordKeys(words)` in `@seal-pool/sdk/stark`. It is a local name: it never goes on chain or to a relayer.

## The account document

```text
document = { "stack": "hash-based", "exportedAt": <ms>, "name"?: <string>, "createdAt"?: <ms>,
             "pools": [entry, …] }
entry    = { "chainId": "<decimal>", "pool": "0x<20 bytes, lowercase>", "deployment"?: <string>,
             "state": state, "app"?: <object> }
state    = { "notes", "requests", "sent", "intents", "legs", "inFlight", "announced",
             "memosScanned" }
```

`state` is the SDK's `PositionWalletState` (`@seal-pool/sdk/stark`, `wallet.ts`) as plain JSON. Integers that can pass 2^53 (shares, intent amounts and times, an in-flight deadline) are decimal strings; digests, keys and nonces are 0x lowercase hex; note secrets and blindings are arrays of KoalaBear elements as JSON numbers; times in milliseconds or seconds are JSON numbers. A field a record doesn't hold is absent (a reader takes `null` as absent too). A reader refuses a field it doesn't know, a record that doesn't parse, and a pool listed twice.

| Field          | Records                                                                                                                                                                   |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `notes`        | `{position, shares, cm, blind?, sk?, pending?, source}`: a note the words don't rebuild. `source` is `received`, `direct`, `rfq` or `link`; `blind` or `pending` opens it |
| `requests`     | `{nonce (16 bytes), pre, purpose ("direct" or "rfq"), position?, until?}`: a precommitment handed out                                                                     |
| `sent`         | `{kind ("pending", "link" or "direct"), position, shares, cm, pending?, precommitment?, linkSk?, memo?, tx?}`: what a refund or the payment's file needs                  |
| `intents`      | `{id, adapter, intent, nullifiers, receivePre, expiresAt, cancelled?}`. `intent` is the SDK's `WireIntent`; `cancelled` is `"pending"`, then the transaction              |
| `legs`         | `{tradeHash, deadline, nullifiers, receives?}`: a proved RFQ leg, its notes reserved until its deadline                                                                   |
| `inFlight`     | the SDK's `InFlightRecord`: an action saved before its proof left the device. A final one (`mined`, `expired`, `replaced`) keeps no `request`, so no proof                |
| `announced`    | `{cm, position, shares, precommitment, memoHash}`: a pending payment a role-3 memo announced, waiting for its payment file. A role-5 memo's payment goes to `notes`       |
| `memosScanned` | how many pool logs' memos were read: a position to resume from, never a fact. A restore reads again every memo since `creationBlock`, or since the deployment without one  |

An RFQ leg receives at a `credit.rho` owner of its first input, which the words rebuild (`docs/hash-based/SPEC.md` §4.4). A request with `purpose: "rfq"` and no `until` whose nonce is the first 15 bytes of a note's nullifier and then an index from 1 to 7 marks that the wallet gave that index out. Its `pre` is only the nonce's own, so that every reader accepts the record, and nobody was given it. Keep these records while the note is unspent: without one, the wallet gives the same precommitment out again. Once the note is spent, the wallet drops them at its next RFQ request. Any other `rfq` request is a `request.rho` precommitment a desk was given, and the note the trade paid is saved with `source: "rfq"`, since the words can't rebuild it. The wallet writes these once a note's indices are used up, with `until` an hour ahead. The command-line wallet and earlier wallet builds write them for every quote.

The scanner saves the earliest unresolved memo position, and never a position past an event that isn't final (the RPC's `finalized` block, or 64 blocks deep when it names none), so a reorganisation while the app is closed can't hide a payment. A relayer copies another relayer's memos only once their event is final, so a memo the relayer answers it doesn't hold (HTTP 404) is read again at the next sync, then less often, the wait doubling from 12 seconds to 5 minutes of chain time, until its event is final and six hours old (`MEMO_WAIT_SECONDS`). A failed request, an incomplete or oversized response, or a body that does not match the event's hash keeps the gap open across restarts. The retry decision uses the public hash and response, regardless of who can decrypt the memo. Other payments can still arrive. A full rebuild (`PositionWallet.rebuild()`, in the web app **Settings → Account and backup → Look for missing payments**) reads the entire history again, including gaps a previous wallet version already passed. The web app also reads every memo again when the account opens with another relayer than the one it last read on this device: the new relayer may hold memos the last one never had.

`app` is the web app's own records of the pool's deployment, in the app's account encoding (big integers as `{"$bigint": "<decimal>"}`, bytes as `{"$bytes": "<base64>"}`): contacts, activity, transfer records, RFQ refusals, announced-payment bookkeeping, withdrawal destinations, known recipients, transaction jobs, relay records, transactions, the creation block and Ethereum wallets (`APP_FIELDS` in `apps/web/src/storage.ts`). A record from a newer version that this one doesn't know is kept as it is and exported again.

`creationBlock` is `{chainId, deploymentId, number, hash}`: a block no payment to the account is older than. The app records it only for words it makes itself, at least 64 blocks below the head and rounded down to a multiple of 50,000, so accounts made in the same period share it. Note discovery and memo reads start there while the chain still holds that hash. The app ignores a block that is not such a multiple and reads from the deployment. Of two copies' blocks a merge keeps the earlier.

`ethereumWallets` are the ordinary Ethereum accounts the SEAL app pays gas and funds deposits from (`apps/web/src/ethereum-wallets.ts`): `{ address, kind, phrase?, index?, privateKey?, addedAt, removedAt? }`. A `derived` wallet's 12-word seed phrase is [BIP-85](https://github.com/bitcoin/bips/blob/master/bip-0085.mediawiki) child `index` of the recovery words (path m/83696968'/39'/0'/12'/index'), its address the phrase's m/44'/60'/0'/0/0: the words make it again without the document, and its phrase reveals nothing of them. A `phrase` wallet is an imported seed phrase at m/44'/60'/0'/0/index; a `key` wallet an imported private key. A removed wallet keeps a record without its secret (`removedAt`); copies merge per address, the latest add or removal winning, a removal winning a tie, then a record with a seed phrase, then the canonical JSON. Every client that opens the document can export them. A list past 200 records drops its oldest removals, never a wallet that wasn't removed. `deployment` is the web app's storage context of the pool. The CLI keeps neither: it imports `state` and writes entries without them.

A typical document is small. An account with a few received notes, requests, sent payments, an RFQ leg and settled actions is about 4 KB. An open intent or an action in flight carries its proof, about 79 KB written as hex, so about 160 KB each while it is open. The first sync that sees the action final drops it: an in-flight record loses its `request`, and an intent that filled, was cancelled or expired keeps its terms with `proof` as `0x`.

### What a saved copy leaves out

A record that is final, and that nothing reads again to recover, refund or reclaim funds, leaves the vault, the account file and the backups at the next save (`apps/web/src/account-compaction.ts`):

- A final `inFlight` record goes 30 days after it ended. Two kinds stay: the claim or reclaim of a payment in `sent`, and a mined spend of an order's note while the order doesn't say it was cancelled and the record names no transaction. When it names one, the order's `cancelled` takes it and the record goes.
- A `sent` payment that landed (`tx`) loses its `memo`. The payment's file opens without it.
- An `rfq` request goes a day after its `until`.

Merging an older copy brings such a record back, and the next save leaves it out again. Whether a backup is up to date ignores all of them, however old. An old private action that no activity record names loses its "Yours" label once its `inFlight` record goes, since that record was all that tied it to the account.

A device vault that would reach its headroom (see [Device vault](#device-vault)) also leaves out records of payments others made to the account, the `notes` that memos and payment files brought, but only two kinds: first those a confirmed log spent at every leaf (collected, or taken back by their payer), then unspent ones the app has classed as too small to collect (an `autoCollect` plan with `manual: "small"`, worth less than 25 claim fees). The wallet lists them (`PositionWallet.leaveOut`). No other unspent payment goes, nor one that an open order, RFQ leg or action in flight holds, and without the wallet's list (a save before the wallet's first in the session or before its first sync, or a list that fails) nothing goes. As few go as bring the vault back under the headroom line, or under 8,000,000 characters when the rest alone passes the line (`roomyVault`, `apps/web/src/storage.ts`). Past 8,000,000 characters the save fails and the last good copy stays. Anyone who knows the account's address can pay it, and about 13,500 payments of dust would otherwise fill the vault and stop every save, so no sync, withdrawal or restore would go through. Dust that auto-collect has classed as too small no longer does, but `announced` payments, direct payments and payments not classed yet always stay: while auto-collect is off on the device, or no claim fee could be quoted, enough of them still fill the vault. The app records that name only the payments left out go with them: their `announcedPayments` entries, the activity rows of direct payments' arrivals and their `autoCollect` plans. The open account keeps every record. After it closes, a collected payment's record is needed for nothing, and one too small to collect comes back from its memo at a restore or full rebuild while a relayer keeps the memo, or from its payment file.

A `sk` that isn't the key of its note's `recipientPk` can't claim the payment, so a reader drops it and keeps the note. Importing the link again, or merging a copy with the right key, restores it.

## Merging

Two copies of the document (a device's, a file's, a backup's) merge without history, and never refuse a copy of the same account. Each record is keyed, and two copies of one key join by a fixed rule:

| Records     | Key         | Two copies of one record                                                                                                                                       |
| ----------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `notes`     | `cm`        | the copy holding more of the opening; else the one whose canonical JSON sorts first                                                                            |
| `requests`  | `nonce`     | every field either holds; `until` the later                                                                                                                    |
| `sent`      | `cm`        | every field either holds; `tx` the one known                                                                                                                   |
| `intents`   | `id`        | A discarded proof stays `0x`. Cancellation progresses from absent to `"pending"` to the transaction hash.                                                      |
| `legs`      | `tradeHash` | every field either holds; `receives` the one known                                                                                                             |
| `inFlight`  | `id`        | the SDK's `mergeInFlight`: the copy further along (`proved` < `submitted` < `broadcast` < `expired` < `replaced` < `mined`) wins, keeping what the other knows |
| `announced` | `cm`        | either; dropped once the note is in `notes` or `sent`                                                                                                          |

`memosScanned` is the lower of the two. Records come out sorted by key, and for fields both copies hold differently the copy whose canonical JSON sorts first gives its value, so the result doesn't depend on the order of the copies or how many times one is merged. Every record is a fact that never changes or a value that moves one way, so the join of two copies loses nothing either holds. A note is spendable only while its commitment is in the pool and its nullifier unspent: a merge can't bring spent funds back. Entries of two pools never merge; `app` records merge by each record's own rule (`apps/web/src/account-merge-material.ts`). A merged address book past 1,000 contacts drops its oldest removals, then the contacts changed longest ago.

A wallet that saves over state another writer changed since its last save (a restore merged a backup in, or a second wallet of the same account saved) saves a three-way merge against its own last save: what it removed since stays removed, what it never saw is kept (`rebasePoolState`, `apps/web/src/wallet-storage.ts`).

## Account file

```text
file       = { "format": "seal-account", "stack": "hash-based",
               "nonce": <base64, 12 bytes>, "ciphertext": <base64> }
ciphertext = AES-256-GCM(K("seal.root|vault"), nonce, aad = UTF-8 "seal-account|hash-based",
                         UTF-8 JSON of the document)
```

Base64 is RFC 4648's standard alphabet with padding; any other spelling is refused. The file has exactly these four fields. It carries no password: only the words open it, on any device, and nothing in it can be guessed offline. A file is at most 8,000,000 characters. Any change to it, or other words, fails the decryption.

The web app's file holds every pool the browser holds the account on: each deployment's saved vault, and the entries a restore brought for deployments not opened since. `seal account export` writes its pool's entry; `seal account import FILE` merges the entry of its pool from a file that may hold others, and says when the file holds nothing of its pool.

## Relayer backup and folder copy

The automatic relayer backup carries the account file, sealed again in a fixed-size slot only the words can name and fill ([Keys](KEYS.md), `apps/web/src/account-backup-crypto.ts`). Every slot is 1 MiB, so the file must fit in 1,048,495 bytes. Nothing is cut to make it fit: a larger account is backed up to a folder or as a downloaded file, and the app says so. With no proof-bearing record open, a document is far below the limit; about five open intents or actions in flight fill it.

The folder copy (desktop Chrome and Edge) is the account file itself, written a few seconds after each change, with a UTC export time, a local writer identifier and a digest of the encrypted file in the name. Previous generations remain available.

## Device vault

Each browser keeps one vault per deployment the account was opened on, under `seal:account:v1:<chainId>:<deploymentId>:<account ID>` in IndexedDB:

```text
vault     = { "format": "seal-account-vault", "stack": "hash-based", "iv": <base64>, "ciphertext": <base64> }
plaintext = AES-256-GCM(K("seal.root|vault"), iv, aad = UTF-8 "seal-account-vault|hash-based",
            { stack, root, pool?, access, createdAt?, app records…, device fields… })
```

`root` is the words' 32 bytes of entropy: every key is derived from it again on open, and none is stored. `pool` is this deployment's entry of the document, without `app`; the app records sit beside it. The device fields are kept by this browser only and are never exported: the access record's name, display estimates (`balanceCache`, `lastValuation`) and timestamps (`backupAt`, `stateChangedAt`). The access record wraps the vault key with a [device password](ACCOUNT_CLIENT.md#account-file-and-access), a [passkey](ACCOUNT_CLIENT.md#passkey-unlock), or both.

Entries of deployments this browser hasn't opened since a restore wait in a registry, sealed like an account file under the vault key (`seal:account-bundles:v1:<account ID>`). The deployment's first open merges its entry into its vault; the entry is dropped after the vault's next save. An export takes what is left in the registry with the saved vaults.

A deployment whose pool is deployed again at a new address (a fork's restart does this) keeps its storage context, so its vault holds the other pool's state. Opening the account, or the wallet on the new pool, moves that state to the registry as the other pool's entry, without a `deployment`, and the vault starts the new pool from an empty state that the words and the chain rebuild. The registry is written before the vault lets go of the state, so nothing is dropped: an export carries both pools, and a deployment of the first pool takes its entry back when it opens. The vault's app records stay with the vault.

A saved vault is at most 8,000,000 characters, and the last 1,000,000 are headroom. A save that would reach the headroom first leaves out records of payments others made that are collected or too small to collect ([What a saved copy leaves out](#what-a-saved-copy-leaves-out)). While the saved vault is within it, the wallet refuses a new payment, split, conversion, order or RFQ precommitment (`addsOptional`, `apps/web/src/wallet-storage.ts`). Cancellations, withdrawals, claims, reclaims and consolidations still save. An account that can't be saved on this device can still be exported, unless it holds a record its own reader refuses.

Only the tab holding the account's lock writes its vault. Each write checks the record's sequence number in the same transaction: another number means another tab took the account over, so the save is refused and this tab locks the account.

## Restore

Restoring takes the words (typed, or from the recovery file) and a device password for this browser.

1. The words give the keys, the account ID and the vault key.
2. Every relayer backup copy the words find, and the account file the person adds, are opened and their documents merged. A backup copy is left out, and reported, when it doesn't open, when it holds a record its reader refuses, or when its entry for this pool belongs to another deployment. The chosen file must open and merge.
3. This deployment's entry merges into the vault (or a new one); the other entries go to the registry. The memo position of every entry is reset to 0, so every memo since the account's `creationBlock` is read again, or since the pool's deployment when it has none. Only this network's relayers were asked for backup copies: each other network asks its own the first time the account opens on it here after the restore, and merges what they hold (`apps/web/src/restore-checks.ts`).
4. The wallet syncs: the words and the pool's logs give back every note the account made itself, the memos give back payments others announced, and the merged records add what neither can.

An account already on this browser is merged, never replaced. With no file and no backup, the words alone still bring back the account's own notes; payments others sent come back from their memos or payment files.

## Privacy and limits

The relayer receives proofs and public action data. [Backups](../guides/BACKUP.md) use fixed-size encrypted copies with separate slot identifiers. Network addresses and the timing of uploads, reads and erasures can still link requests. The chain stores commitments, nullifiers and memo hashes. The account document is encrypted offchain with AES-256-GCM under a key derived from the recovery words. Anyone with the words can decrypt a copy.
