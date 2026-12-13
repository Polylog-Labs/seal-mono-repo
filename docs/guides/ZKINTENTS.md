# zkIntents

A **zkIntent** describes what you want to do and includes a zero-knowledge proof that
authorizes it. For a swap, you choose what to sell, how much you must receive and
when the order expires. Your device makes the proof. Anyone can fill the order onchain
under those terms.

## What a zkIntent contains

| Part                 | What it is                                                                                                           |
| -------------------- | -------------------------------------------------------------------------------------------------------------------- |
| The action           | What should happen, with its limits. For a swap: what you sell, the least you accept in return, and until when.      |
| A proof              | It shows that you control the funds and that the action follows the pool's rules.                                    |
| The fee you accepted | For relayed actions, the relayer's quoted fee. It is paid only if the action succeeds.                               |

The proof keeps your account balance and input notes private. Published swap orders
reveal the positions, amounts and timing. These details can help observers link orders.

## Who executes it

- **Swaps and limit orders.** The zkIntent is published to an order hub. Any solver can fill it.
  A swap is a short auction that starts at a live quote and falls to your minimum; a limit order keeps
  one price until it expires. The contract checks that you receive at least the amount in your terms,
  or the fill fails. The solver can trade the sold tokens first. It must cover the
  amount due to you plus any protocol fee.
- **Transfers, withdrawals and conversions.** A relayer submits the zkIntent and pays the gas.
  It receives the fee you accepted only when the action succeeds.
- **Private quotes.** You and a maker each prove one payment to the other, and the
  two settle together in one transaction. A relayer or either side can submit them. See
  [Swap](SWAP.md#private-quotes).
- **You.** You can also submit actions from your own wallet. That links the action to your wallet's
  address, but it needs no one else.

## What a relayer can and cannot do

A relayer sees the action's public terms and proof. For a swap, the order hub publishes
the same information. The proof does not disclose your spending key.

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
- **Keys stay on your device.** A relayer receives the proof and public data. It never needs your spending key.
- **Safe by construction.** The terms are enforced by the contracts, not by the relayer's good
  behavior.

Relayers can share public zkIntents with neighboring order hubs. Any solver that sees a copy can
fill it, even after the first hub goes offline. Paying a share to the originating relayer is a
future proposal.

For the technical design, see [ZK Intents](../protocol/ZK_INTENTS.md) and
[the intent service](../operations/RELAYER.md).
