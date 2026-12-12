# zkIntents

A **zkIntent** is a zero-knowledge proof that a relayer can execute. You decide what you want to do,
such as swap, send, withdraw or adjust a position. Your device proves that you are allowed to do it,
and anyone can carry it out onchain. The proof fixes the terms: a relayer can submit it or decline
it, but it cannot change it.

## What a zkIntent contains

| Part                 | What it is                                                                                                           |
| -------------------- | -------------------------------------------------------------------------------------------------------------------- |
| The action           | What should happen, with its limits. For a swap: what you sell, the least you accept in return, and until when.      |
| A proof              | Made on your device. It shows that you own the funds and that the action follows the pool's rules, and nothing more. |
| The fee you accepted | For relayed actions, the relayer's quoted fee. It is paid only if the action succeeds.                               |

The proof reveals no balance, no history and no link to your other activity. It shows only that the
action is allowed.

## Who executes it

- **Swaps and limit orders.** The zkIntent is published to an order hub. Any solver can fill it.
  A swap is a short auction that starts at a live quote and falls to your minimum; a limit order keeps
  one price until it expires. The contract checks that you receive at least the amount in your terms,
  or the fill fails. Solvers need no permission and no capital of their own.
- **Transfers, withdrawals and conversions.** A relayer submits the zkIntent and pays the gas.
  It receives the fee you accepted only when the action succeeds.
- **Private quotes.** You and a maker each prove one payment to the other, and the
  two settle together in one transaction. A relayer or either side can submit them. See
  [Swap](SWAP.md#private-quotes).
- **You.** You can also submit actions from your own wallet. That links the action to your wallet's
  address, but it needs no one else.

## What a relayer can and cannot do

A relayer sees the action's public terms. For an order, those are the two positions, the amounts, the
auction and the expiry, which are public on the order hub anyway. It does not learn who you are,
which notes you spend, your balance or your history.

A relayer cannot change the amounts, the recipient or the limits, and cannot take more than the fee
you accepted. The contracts reject anything else. The worst a relayer can do is refuse or delay your
zkIntent, and then you can use another relayer or your own wallet.

## Ending an order

An order ends when it fills, when it expires, or when you cancel it. To cancel, your wallet spends
one of the order's notes in a private transfer to yourself, which needs no signature; a relayer can
submit it for you without learning who you are, or you can submit it from your wallet. Removing an order from an order hub does not cancel it, because
the proof is already public.

An open order does not move or lock anything onchain. Spending the notes it uses would cancel it, so
the app keeps those notes aside until the order closes.

## Why this design

- **No gatekeepers.** Anyone can run a relayer or a solver. No list of approved fillers exists.
- **Proofs stay on your device.** Nothing secret is sent to a relayer.
- **Safe by construction.** The terms are enforced by the contracts, not by the relayer's good
  behavior.

Relayers can share public zkIntents with neighboring order hubs. Any solver that sees a copy can
fill it, even after the first hub goes offline. Paying a share to the originating relayer is a
future proposal.

For the technical design, see [ZK Intents](../protocol/ZK_INTENTS.md) and
[the intent service](../operations/RELAYER.md).
