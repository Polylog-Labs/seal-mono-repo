# Fees & Costs

SEAL charges no protocol fees at launch. Swap fees are capped at 0.25% in the contracts. Deposits, withdrawals, transfers and idle↔Aave conversions can never carry a protocol fee.

Review the active rates and complete quote before submitting. Execution costs are charged separately.

## What you may pay

| Cost            | When it applies                                                       | Who or what sets it                                      |
| --------------- | --------------------------------------------------------------------- | -------------------------------------------------------- |
| Network gas     | Wallet-submitted approvals and actions, including failed transactions | Network conditions and transaction execution             |
| Execution fee   | Intent execution                                                      | The reviewed service quote, separate from protocol fees  |
| Order fill fee  | Each swap or limit order fill, paid by the solver                     | The intent contract: 0% at launch, at most 0.25%         |
| Private quote   | A trade with a maker through private quotes                           | Maker spread and any authorized execution charge         |
| Swap execution  | Uniswap swaps                                                         | DEX liquidity fees, price impact and permitted slippage  |
| Browser proving | Local computation                                                     | Device time and resources; no remote proving-service fee |

Deposits, withdrawals, private sends, claims and position conversions carry no SEAL protocol fee. This is fixed in the contracts: there is no fee setting for them, so no one can add one later. Aave yield is not charged either: all of it belongs to your notes.

Sandbox funds and cost displays are demonstrations. They are not bills for public transactions.

## Launch policy and activation

Every protocol fee starts at 0%. The swap and limit fill fee has a hard-coded maximum of **0.25% (25 bps)**. The pool manager can set any rate from 0% to that cap. Every increase requires fourteen days' notice; decreases can apply immediately. The expected intent fill rate is 5–15 bps, subject to the pool manager setting it. The contracts enforce the cap and the notice, without measuring volume.

Check current rates and pending changes in the app. Full limits and accounting are in [Protocol Fee Policy](../protocol/FEE_POLICY.md).

## Intent service fees

A small execution fee to cover gas applies to actions the intent service submits, such as sends, withdrawals and conversions. Review the current quote before submitting your intent for execution. The review shows the fee and what arrives even when the fee is a large share of a small amount, over 1% for example, and you decide; only a fee that would take the whole amount is refused.

The fee follows the gas price now. When the next base fee is more than 20% above its 30-day median, the review and the Gas page say so in one line, such as "Gas is high: 35% above its 30-day median (12 gwei vs 9 gwei)". An action that can wait may cost less later. The relayer keeps the median, of hourly median base fees over 30 days, and publishes it with its batch queue at `GET /relay/batch`; the app reads no fee history of its own. Sepolia relayers report Ethereum mainnet's gas, which test fees are priced at. When the relayer gives no median yet, nothing is shown.

A payment, a link's claim or cancel, a collect, a reclaim or a withdrawal can also wait in the relayer's batch for a lower fee, where the deployment settles batches. Under **When it settles**, **Batched** picks how long it may wait (1, 4 or 12 hours) and, under **Cheaper if you can wait**, its share of a batch: **Standard** (8 slots, the default), **Saver** (16 slots, the cheapest, which may wait longer) or **Group** (4 slots, for several of your own sends). Each fee is quoted on its own. The review reads the relayer's queue every 12 seconds and recommends a batch only when one is likely to form in time: its forecast gives even odds, or at least 4 others wait and their fees already cover half of it. A batch that doesn't form in time charges nothing, and the funds are free again. Swaps, limit orders, private quotes, conversions and combines never wait in a batch.

A payment's fees come on top of it, so the recipient receives the amount you send. A reclaimable payment also carries the fee for its recipient's claim. See [What they receive](SEND.md#what-they-receive).

Direct submission pays network gas without an execution service charge. An unavailable quote cannot establish the final execution cost.

## Order fees

Publishing a swap or limit order to the order book is free. The solver pays gas to fill it. For a market swap, the review shows **Solver gas** as a deduction from the market quote.

If the pool has yet to record a root containing your funds, a market swap can record it during the fill. A limit order needs that root before publication. You can wait or sign a separate wallet transaction to record the root and pay its gas. If you split a note first, the review shows the separate fee for the split.

The solver pays the protocol fee on top of your credit in the received token. The fee starts at **0%** and is capped at **0.25%**. A decrease takes effect immediately. An increase takes at least 14 days. The review shows any active fee. A fill must still credit the amount required by your order.

Price impact and the slippage you allow affect what a market order receives. The solver's own route costs, such as Uniswap liquidity fees, are the solver's. See [Swap](SWAP.md#costs-and-dependencies).

In the hosted [Private quotes](SWAP.md#private-quotes) flow, the maker includes its spread and any network cost in the amount it offers you. The wallet sets the separate public relayer fee to zero.
