# Transfer Delivery

On the hash-based pool a payment reaches its receiver as a **memo**
(docs/hash-based/SPEC.md §4.13). Every action binds `memoHash = keccak256(memo)` in its proof's
context, and the pool's `Transact` or `Consolidate` event records that hash. The memo itself, a
1,502-byte X-Wing envelope (format byte `0x02`) sealed to the receiver's viewing key, never goes
on chain. Every memo has that one size, padded with random bytes, so its length shows neither the
asset, the amount nor the kind of payment.

The relayer started by `make run` keeps memos in its PostgreSQL database (schema `seal_delivery`,
[030_memo_store.sql](../../intent-service-rs/migrations/030_memo_store.sql)) and serves them to
anyone, by hash and as one feed. A store can withhold a memo but never alter one: a memo is
accepted only when it hashes to the bound value.

## Sender and receiver flow

1. The sender's wallet encrypts the memo and keeps it in its encrypted account before anything is
   sent. A pending payment also has a payment file, the fallback for a receiver who never sees
   the memo; the sender can reclaim an unclaimed pending payment after seven days.
2. A relayed action carries its memo in the sealed submission (`POST /relay/submit`). The relayer
   stores it once the action is mined. An action the wallet sends itself uploads its memo:
   `PUT /memos/{memoHash}` with the raw bytes, under admission work. If the store can't be reached
   or refuses the memo, the web app sends the payment without it and tries the upload once more
   after it lands. If that fails too, the receipt says to send the recipient the payment file.
3. The receiver fetches the memo of every new `Transact` and `Consolidate` event in the pool's
   logs and tries each with its viewing key. Up to eight are read by `GET /memos/{memoHash}`; more
   come from `GET /memos/feed`, 500 at a time, and by hash where the feed lacks one or fails. An
   account made in the app starts at its creation block, rounded down to a multiple of 50,000; one
   restored from the words alone starts at the pool's deployment. A memo that opens names a
   note; the wallet checks it against the pool's events before showing it. A reclaimable
   transfer to a SEAL address carries the pending note's `refundPk` and `rho` in its memo (role
   5, SPEC §4.13), so the receiver holds it to claim with no payment file. A direct one carries
   the note's `blind` (role 6), so the note is ready to spend.
4. Recovery from the 24 words alone needs no memo: each output the words derive carries a
   symmetric hint on chain, and the wallet rebuilds its notes from the pool's logs, read from the
   relayer's `GET /history/logs` or its own RPC.

## API and storage

| Route                                      | Answer                                                                                                                                                           |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PUT /memos/{memoHash}`                    | Stores 1,502 bytes of format `0x02` that hash to `memoHash`. `422 memo_mismatch` otherwise. Admission work as every write.                                       |
| `GET /memos/{memoHash}`                    | The memo's bytes (`application/octet-stream`), backed or provisional, or `404`.                                                                                  |
| `GET /memos/feed?after=N&limit=M[&wait=S]` | Every backed memo after sequence `N`, with its bytes, as `entries`, `next`, `hasMore` and `head`. A caught-up read may wait up to `S` seconds for the next memo. |

A memo is **backed** once an indexed `Transact` or `Consolidate` of the pool binds its hash: it is
then kept and joins the feed in the order it was backed. Until then it is **provisional**: an
event has an hour to bind it, from the upload or, for the relayer's own actions, from the mined
receipt. `GET` answers `404` once that hour ends, and storing the memo again gives it another
hour. The relayer deletes a provisional memo only once its history has read the finalized
blocks of its hour, so a restart or a delayed history never deletes a memo whose event is still
to be indexed. The relayer's own actions' memos count toward the storage limit and are exempt
from the upload limits. A new upload displaces the oldest when 1,000 uploads are waiting.
Each client can have 32 waiting uploads. Onion clients sharing one identity have 256 together.
Additional uploads from the same client return `429` until earlier ones are backed or expire.

### Replication

`archivePeers` in the service configuration lists up to eight other relayers as HTTPS origins,
such as `["https://intent.example.org"]`. The service reads each peer's `GET /memos/feed` from
where it stopped, checks each memo's form and hash, and keeps those that a finalized event in its
own history backs, so no peer has to be trusted. One whose event this relayer has not seen yet is
retried for a few passes, then skipped. The same list names the relayers that copy account
backups.

### Storage

The quota is 1 GiB of accounted memo data (`seal_delivery.state.max_bytes`). Queries use bound
parameters, verified TLS and a bounded connection pool; connection details and SQL errors are not
sent to clients.

## Reading the memo store

From where it starts, a wallet asks for the memo of every pool log, whatever payments are its own,
through the feed or by hash, and tries every memo locally. So the relayer learns that a device uses
SEAL, its network address and when it is online, but not which payments it receives, or that two
payments went to the same receiver. Relayers that copy the store read the same feed. Tor hides the
network address as well.

Where a wallet starts also says something. A wallet that was closed resumes at the first memo it has
not read, which shows about when it last read them. An account restored from its account file starts
at its rounded creation block, which shows the period it was made in: 50,000 blocks, about a week on
Ethereum. Every account made in that period starts at the same block, but the relayer can use it
with the address and the timing to guess that two restores are of one account. Few accounts made in
a period hide each other less.

A wallet bounds what it reads from a feed in requests and time, and waits at most a minute when the
feed answers `429`; then it asks by hash. A relayer can still withhold a memo by hash, so the payment
file remains the fallback.

The relayer sees ciphertext and hashes, never keys or plaintext. It can observe upload timing and
request metadata. Encryption does not provide network anonymity.

## Activation and verification

`make run` applies the schema on every start; `make delivery-migrate` applies it once as the
database owner when the service's role may not create tables. `SEAL_TRANSFER_DATABASE_URL`
optionally selects a separate server credential; otherwise `SEAL_DATABASE_URL` is used. Never
expose a PostgreSQL URL through a `VITE_*` setting or an HTTP response.

`cargo test --locked --manifest-path intent-service-rs/Cargo.toml memos -- --ignored` runs the
store against a disposable loopback PostgreSQL (`SEAL_TEST_PG_BIN` selects an installation):
provisional and backed memos, expiry and the feed. `just test-relayer-fork` checks, on an Anvil
mainnet fork, that the memos of relayed actions are stored once mined, served by hash and listed
in the feed, and that a receiver's scan finds a payment through them.
