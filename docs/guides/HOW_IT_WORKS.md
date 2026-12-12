# How SEAL Works

SEAL is one pool contract on Ethereum that holds everyone's tokens, and a wallet in your browser
that proves what you may do with your share. This page explains the moving parts in plain terms.
The [Architecture](../protocol/ARCHITECTURE.md) and the [specification](../protocol/SPEC.md) give
the exact rules.

```mermaid
flowchart LR
    W["Public wallet"] -->|deposit| A(["Private notes"])
    A -->|"send, swap, earn"| B(["New notes"])
    B -->|withdraw| X["Any address"]
```

Deposits and withdrawals are public. Everything between them happens inside the pool, in private.

## Notes instead of balances

When you deposit, the pool does not credit your address. It records a **note**: a private record
that a number of shares in one position (a token, held idle or lent on Aave) belong to the holder of a key. The chain stores only the note's
**commitment**, a hash that hides its contents, in a Merkle tree that every user and every asset
share. Your wallet keeps the note itself, encrypted, and can rebuild it from your 24 recovery words
and the chain.

To spend a note, your wallet publishes its **nullifier**, a value only the owner can compute, with a
proof that the note is in the tree. The pool rejects a nullifier it has seen before, so no note can
be spent twice, but nobody can tell which commitment a nullifier belongs to. This is Zcash's shielded-note
model, and SEAL follows it.

Every spend creates new notes: the payment for the recipient and your change. Value is conserved
per position, so one token's shares can never pay for another's. Every private action has the same
shape: it spends two notes and creates three (a payment, your change and a fee note for the relayer).
When you need fewer, the wallet fills the gaps with dummy inputs and empty notes that look exactly
like real ones, so nobody can tell a payment from a withdrawal's change or count how many of your
notes it used. If you hold many small notes, the wallet first merges up to eight of them into one.

If two of your devices try to spend the same note, only the first action settles: the second
publishes a nullifier the pool has already seen.

## Proofs made on your device

Each action is a zero-knowledge proof that your browser makes locally, in one or two seconds on a
recent laptop (longer on a phone or in a browser that runs it on one thread). The proof shows that you own the notes, that they are in the tree, that value is conserved
and that the action is exactly the one you approved. It reveals nothing else: not which notes, how
much they hold, or anything about your history. Nothing secret leaves your device.

SEAL's proofs are **STARKs**. A STARK rests only on hash functions: there is no secret setup
ceremony whose leftovers could let someone forge proofs, and no elliptic curve that a future quantum
computer could break. The price is size. A proof is about 79 KB, and checking it on Ethereum costs
about 4.4 million gas, several times what an elliptic-curve proof costs. See
[Gas & Transaction Costs](../operations/COSTS.md) and [proof soundness](../hash-based/SOUNDNESS.md).

### Sharing the cost: one proof for many actions

Because checking a proof is most of the cost, SEAL can also settle actions in batches. Every user
still makes an ordinary private proof on their own device. An **aggregator**, which anyone can run,
then makes one more proof stating that it checked all of them, a proof about proofs, and the pool
checks only that one. Each action is still settled exactly as it would be alone, so the aggregator
cannot change an amount or redirect a payout, and it learns nothing that the chain does not publish
anyway. With sixteen withdrawals in one batch, each costs about 1.3 million gas instead of about 4.5
million. Batches need enough members to pay off, so they are run by operators for groups of
withdrawals, and the app sends each action on its own today.

## Who submits your transaction

A proof still has to reach the chain. You have two choices:

- **A relayer** submits it, pays the gas, and takes the fee you approved, only if the action
  succeeds. The relayer, not you, appears as the sender. It can refuse or delay your action but
  cannot change it: the proof fixes the amounts, the recipient and the fee. Anyone can run a
  relayer.
- **Your own wallet** can submit deposits, transfers, withdrawals, conversions and cancellations
  itself. It pays the gas, and its address becomes public as the sender.
  Orders need an order hub and private quotes need a relayer's maker directory.

Relayers also carry two kinds of encrypted data. They keep payment messages for their
recipients, and they store automatic backups of your account that only your recovery
words can open. See [Automatic Backup](BACKUP.md).

## Trading from a private balance

There are two ways to trade, and both start from your notes:

- **zkIntents, for public liquidity.** Your wallet proves an order: what you sell, the least you
  accept and until when. It goes to an order hub, and any solver can fill it from Uniswap, another
  venue or its own inventory. A market order is a short auction that starts at a live quote and falls
  to your limit; a limit order holds one price. The contract checks that you receive at least your
  price, and your proceeds arrive as a new private note. The fill is public, but nothing in it points
  to your wallet. See [zkIntents](ZKINTENTS.md).
- **Private quotes, inside the pool.** You ask makers you choose for a price. The trade settles as two
  private payments in one transaction: you pay the maker and the maker pays you. The chain shows that
  a trade settled, but not the assets, the amounts or either party. When a relayer is paid from an idle position, the chain shows that fee's position and amount. Anyone can
  run a maker. See [Swap](SWAP.md#private-quotes) and [Run a Maker](MAKER.md).

## Earning

Each listed token has an idle position and, where listed, an Aave position. A note holds shares of
one position, so a note in an Aave position keeps its number of shares while each share redeems for
more of the token as interest accrues. You can convert between idle and Aave without leaving the pool. See
[Earn](EARN.md).

## What nobody can do

The pool is built so that no one else has a say over your funds:

- **No upgrades and no pause.** The contracts cannot be replaced or changed, and nobody can stop
  transfers, fills, cancellations or withdrawals.
- **Permissionless contracts.** The contracts allow deposits and private spends without an operator’s approval. The Vercel frontend [screens funding addresses](DEPOSIT.md#deposit-address-screening). Screening is off by default for self-hosted builds and relayers.
- **A narrow pool manager.** It can list new assets and set the fee on swaps, capped at
  0.25%. It starts at 0%, and any increase waits 14 days. The manager cannot touch user funds or add a fee to deposits, withdrawals,
  transfers or conversions.
- **A way out without us.** If the team and its servers disappeared, the `seal` command-line wallet
  rebuilds your account from your words and the chain and withdraws your funds. See the
  [walk-away test](CROPS.md#the-walk-away-test).

Some limits sit outside SEAL. A token's issuer can freeze addresses or pause its token, Aave can run
short of liquidity, and the chain must include your transaction. See
[Risks & Security](RISKS_SECURITY.md).

## Learn more

- [Privacy](PRIVACY.md): exactly what each action reveals, and to whom.
- [zkIntents](ZKINTENTS.md): how orders are proved, filled and cancelled.
- [Post-quantum Security](POST_QUANTUM.md): what is quantum-safe, and what still is not.
- [Security Model](../security/SECURITY.md): the technical assumptions behind all of this.
