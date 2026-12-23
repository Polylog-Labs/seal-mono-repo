# Swap

Trade from your private balance. Tap, focus or hover over the info label below the tabs to see what each route shares.

- **Swap** uses public liquidity at the market price. A solver fills your order. The public order book and the onchain fill show the pair, amounts and price without identifying who placed the order. Your SEAL address and balance stay private. Timing and amounts can still help observers link trades.
- **Limit** uses the same public liquidity and reveals the same details. You set the price. Your order waits for a fill at that price or better until it expires.
- **Private quotes** bypass the public order book. Each maker you ask sees the pair and the rounded amount. The assets and trade amounts stay hidden onchain. See [Private quotes](#private-quotes).

Your browser proves the trade. The solver or maker arranges settlement, and the received asset returns to your private balance. For a limit order using funds that just arrived, the pool may need to record a snapshot containing those funds first. You can wait or connect a wallet to sign this extra transaction and pay its gas. See [Order fees](FEES.md#order-fees).

## Market and limit orders

Open **Swap**, choose the asset to sell and the asset to receive, and choose a tab:

- **Swap** is a market order. Every amount on the ticket is what reaches your balance after fees. **Buy** shows the expected amount (**Expected after fees**). Under the amounts, the ticket adds it up from top to bottom: **Market quote for** your sale, **Solver gas** (the cost of the fill, deducted from the quote), the **Protocol fee** while it is above 0%, any **Relayer fee** for a note split, and **Expected**. The line under it, **You receive at least … after fees**, is your minimum at your maximum slippage. The order starts at the expected amount, the most a fill can credit, then falls to that minimum over 60 seconds, so a solver fills it as soon as it matches the market. It stays valid for 5 minutes. Set **Maximum slippage** with the gear button: **0.1%**, **0.5%**, **1%**, or a custom value. A swap between two dollar stablecoins, such as USDC and USDT, starts at **0.1%**, so 1,000 USDC can't fill below about 998 USDT; every other pair starts at **0.5%**. The slippage only covers the price moving: the solver's gas and the protocol fee are taken off the quote before it. A value you set yourself stays for every pair. When your slippage leaves less than a solver's gas, the ticket says the swap may not fill.
- **Limit** fills only at your price or better. Enter the price in **When 1 … is worth**, or choose **Market**, **+1%**, **+5%** or **+10%**. The receive amount follows the price, and a fill credits exactly that amount (**Exact, after fees**): the solver pays the protocol fee and the gas. Choose how long the order stays open under **Expiry**: **30 min**, **1 hour**, **1 day** or **Custom**. Custom takes any number of minutes, hours or days. The default comes from **Settings → Your experience → Intent expiration**, 30 minutes unless you change it.

Swap is selected when the page opens. Swap and Limit are available when the deployment has an order hub, and Swap needs two different tokens. Private quotes appears when the deployment has an RFQ adapter.

For public Ethereum token swaps the wallet compares Uniswap V3, selected Curve pools and two-route splits after estimating gas. The filler checks current prices and simulates the fill. The route and final proceeds can change before the transaction lands. Private quotes settle from maker inventory. Their price comparison uses gross market output before network charges.

**Minimum order.** A solver pays gas to fill an order, so swaps and limit orders start at a minimum size, valued in USD:

| Network         | Minimum order |
| --------------- | ------------: |
| Ethereum        |          $250 |
| Base            |           $10 |
| Sepolia         |            $1 |
| Any other chain |           $10 |

Below it, the ticket names the minimum and the review button stays off. Without a price for either asset, the ticket cannot value the order and leaves the check to the relayer, whose own minimum is lower. Private quotes follow each maker's listed sizes instead.

**Order settings** opens **Advanced settings**. **Earn yield on received assets** supplies what you receive to Aave, where it starts earning. Turn it off to hold the received asset without yield, which uses slightly less gas.

Every order fills in full or not at all. Your funds stay available in your balance until a fill. Spending the same notes elsewhere ends the order.

When you hold an asset both idle and on Aave, the ticket names the position it sells from, for example **Balance: 897.34 · Aave**, and **Sell from** switches between them. It also shows what open orders hold (**… in orders**). **MAX** takes that position's free balance: your balance less what your open orders hold. The notes behind an open order cannot back another order until it fills, expires or is cancelled. When an amount doesn't fit, the ticket says why in plain words (the balance is split across positions, or an open order holds part of it) and offers a way out. Amounts show at most six decimals; what you receive or can spend rounds down, and fees round up.

In a limit-order review, **Held until it closes** shows the value of the notes the order reserves. **Still spendable** shows the rest of the position after the split fee. Both update when you switch between **Split first** and holding the whole note. Holding the whole note spends it as it is, with no relayer fee. The split's **Relayer fee** is in the asset you sell. If splitting would spend as much as it frees, the order holds the whole note. A note previously shown to a maker still needs a fresh commitment. If your wallet pays for the split, its network gas is in ETH.

A limit order can hold its notes for hours, so when its note holds more than the order, the app first splits it into an exact note and one for the rest, in one extra private step that the review shows with its fee. The order then holds only its own note. A market swap fills within about a minute, so it holds its whole note and needs one proof. One trade spends at most two notes of the balance it sells. When an amount needs more, the panel says so and, if the intent service can submit it, offers to combine that balance's notes into one (see [Your notes](SEND.md#your-notes)). You can also choose a smaller amount.

## Review and publish

Choose **Review limit order** or **Review swap**. The review replaces the ticket. Use Back or close the review to return to the filled ticket. Check the following details before submitting.

- **Sell** and **Receive at least** (a limit order: **You receive**), and for a limit order the price: **At 1 … = … or better**. The (i) beside the price explains it.
- **Sell from** and **Receive into**: the positions that pay and receive.
- **Order terms**, starting with the arithmetic of what you receive. A swap: **Market quote**, then each fee with the token it is charged in (**Solver gas**, **Protocol fee**, **Relayer fee**), **Expected** after them, and in bold **You receive at least**, your minimum. A limit order: **At your limit**, **Relayer fee** and in bold **You receive exactly**. Publishing an order costs no relayer fee; when the app splits your note first, the split's fee shows as the **Relayer fee**, charged in the asset you sell on top of the order. Then the auction (market orders: where it starts and how long it takes to reach your minimum), **Fill: Whole order, any solver**, the expiry, a limit order's protocol fee and **Network gas**. A protocol fee of 0% reads **None**.
- What the chain shows: the trade comes from SEAL, not from you, so nobody can see it was yours. Its amounts and timing are public, so how well that hides you depends on how many others use the pool.

Choose **Place limit order** or **Submit swap** in the review to go ahead. The progress panel, **Placing limit order** or **Placing swap**, shows the proof as it is made in your browser. When the proof is ready, choose **Publish order** to send it to the order hub. Publishing needs no wallet transaction and no gas. Choose **Discard proof** instead and nothing is published.

A published order is not yet a fill. Follow a limit order under **Open orders** until a solver fills it.

### Follow a market swap

After you publish a swap, the panel follows it step by step:

1. **Proof generated.**
2. **Published to solvers**, once the relayer's order book lists it.
3. **Auction**: the amount a fill would pay now and the time left to your minimum, for example **Now 99.43 DAI · 29 s → minimum**.
4. **Filled by a solver**. At your minimum it reads **Waiting for a solver · expires in 4:12**.
5. **Private balance updated**, with what you received and a link to the fill transaction.

The steps follow the intent contract's events and your account's sync; only the countdowns use your device's clock. Closing the panel doesn't stop the swap, and the ticket won't place the same order again while it runs. If no solver fills it before it expires, the panel says **Not filled. Your USDC is back in your balance.** (with your asset), gives the reason and offers **Try again** with the same amounts.

## Private quotes

The **Private quotes** tab asks the configured services which makers are available. Each service lists one maker by ID, the pairs it quotes and the sizes it accepts. The service supplies that ID. The app checks the trade terms, but the ID carries no signature proving who operates the maker.

Enter an amount with your account open. **Quote request** shows the amount the makers will see. Select its info label for the rounding rules. Choose **Get best quote** to request quotes. The app asks up to three randomly selected makers for the amount rounded down to two significant figures. It also checks the market quote for the same size. Before showing an offer, the app checks the pair, amount, network, adapter, receiving note, trade hash and deadlines.

**Max slippage.** Set it with the settings button, as on Swap (0.5% by default on every pair, since a maker quotes under the reference by its spread), or choose the percentage under the amounts. The tab takes the best quote that pays at least the reference less your max slippage, and opens its review at once, so you confirm once and never have to click fast. The line under the amounts names the reference: **the market quote on Swap**, or, when the market has no quote for the size (a thin test market, or a network without one), **the best maker quote when you asked**.

**When no quote is within your slippage.** The tab says so, with the best price on offer, how far it is below the reference and how far past your limit, and offers **Use Swap**, **Ask again** and **Change slippage**. Quotes outside your limit stay listed but can't be selected.

Below the quotes, each listed maker shows the sizes it accepts, such as **From 1 USDC** or **Up to 2.5 WETH**. **Makers** opens the full list with each maker’s pairs, sizes and refusal history on this device. Ask all makers, your own list or one maker. All makers skips a maker after three refusals.

**When no maker can fill.** If the amount is above every maker's size, or no maker answers in time, the tab says **Insufficient maker liquidity for this size. Try a smaller amount, or use Swap.** **Use Swap** opens the Swap tab with the same amount. The Private quotes tab never sends your trade to the public market by itself. When no maker is listed, the tab says **No makers are quoting right now** and links to [Run a Maker](MAKER.md).

**Review and accept.** Check the maker ID, how long the quote remains valid and the exact amount you will receive. Choose **Accept quote** to prove your side of the trade. The maker checks your proof and submits both sides for settlement. They settle together or the trade fails.

**If the quote runs out during the review.** The tab asks the same makers again by itself, up to twice, and opens the best new quote within the same max slippage of the same reference. Makers set how long their quotes last: about a minute or two for a pair of stablecoins, under half a minute for a volatile pair.

The maker's offer already includes its spread and any network cost it charges. When the maker supplies a breakdown, the review shows these costs in the asset you receive. The hosted wallet adds no separate fee to the amount you sell.

**If the maker doesn't settle.** If you never sent your proof, your notes are free immediately. Once you send the proof, the wallet reserves the notes while the maker can still settle. The app accepts a settlement deadline up to ten minutes away.

**What a maker learns.** Each maker you ask learns the pair and rounded size. The maker whose offer you accept also receives your proof, including its public nullifiers and commitments. Settlement publishes both proofs, the two payment commitments, the deadline and the nonce. In the hosted flow the trade amounts and assets stay private on chain.

## Order book and your orders

In Limit mode the **Order book** lists the open orders for the pair from the public order hub, with price, size, total and the spread. Prices are what a fill would credit now. Select a level to use its price. Your own orders carry a small dot. They appear at once, and still appear while the order hub cannot be reached.

The orders panel has **Open orders** and **Order history**. Each row shows the time, type (Limit or Market), sell and receive amounts, limit price, expiry and status:

| Status                           | Meaning                                                                      |
| -------------------------------- | ---------------------------------------------------------------------------- |
| Not published · no proof         | Proving stopped, for example when the device went offline. Nothing was sent. |
| Open                             | Published and fillable until it expires.                                     |
| Filled                           | A solver filled it; the received asset is in your balance.                   |
| Cancelled onchain                | A cancellation was confirmed.                                                |
| Expired                          | The expiry passed. It cannot fill.                                           |
| Funds moved · no longer fillable | The notes behind the order were spent by another action.                     |

An order past its expiry reads **Expired** at once and moves to Order history by itself. Activity keeps every order, with its date. Each swap, limit order and private quote is one row with both tokens and what it sold and bought, such as `3,000 DAI → 2,998.71 USDC`. Until an order fills, the bought side is its minimum, marked **min**. Opening the row shows the same status, the effective rate, the route and the fill transaction. All of it comes from your account's own records.

An order with no proof was never published, so nothing can fill it. Choose **Discard** to remove it from the list. It does not use an order slot.

Each open order uses one of the account's 31 order slots. The panel shows how many are in use.

## Cancel an order

Choose **Cancel** on an open order. You have two options:

- **Let it expire · free.** The order stops being fillable at its expiry. There is nothing to sign or pay, and your funds stay available until then.
- **Cancel now with your wallet · pays gas.** Your connected wallet sends the cancellation and pays the gas. Its address becomes public as the one that cancelled this order.

**New notes.** A swap of notes from the last few minutes, such as a fresh deposit or payment, is placed straight away at no extra cost: the solver's fill commits the pool's newest root as it goes. A limit order fills later, so it needs that root committed first: your connected wallet sends the commit, paying its gas in ETH, before the order is placed. Without a connected wallet, place the limit order in a few minutes, or connect one.

Removing an order from the hub does not cancel it. A published proof is public, so only expiry, an onchain cancellation or spending its notes ends it.

## What remains public

The sold amount, the two positions, the auction, the expiry and the fill are public. The note openings and the owner are not. A fill credits a note of a visible amount, so withdrawing that exact amount later links the two. The solver's route, for example a Uniswap swap, is public. See [Privacy](PRIVACY.md) and [ZK intents](../protocol/ZK_INTENTS.md).

## Costs and dependencies

Publishing the proof is free. A preparatory note split can incur a relay fee. A limit order using newly received funds can also require a separate wallet transaction to commit the root. The solver pays the gas and protocol fee for the fill. For a market order, the starting amount reflects these costs. See [Order fees](FEES.md#order-fees).

A fill needs a solver and enough liquidity for its route. A limit order far from the market may never fill. Orders also depend on Aave capacity for lending assets, token behavior and SEAL contracts. Read [Risks & Security](RISKS_SECURITY.md).

On Sepolia, Swap and Limit route test USDC, USDT, WBTC, wstETH and EURC through funded mock pools. Each pool charges 0.05%. Swaps between two non-USDC assets in this group use two pools. ETH and WETH pairs use Sepolia's Uniswap V3 pools when liquidity is available. The default Sepolia RFQ maker quotes test USDC and USDT.

The sandbox shows demonstration swap tickets. Its fallback prices are labeled **Demo estimate** and do not establish an executable price.
