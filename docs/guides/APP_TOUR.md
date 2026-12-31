# Tour of the App

A walk through every page of the SEAL app: where things are and what each page shows.

Each task has its own page. The top navigation shows Overview, Shield, Swap, Transfers, Activity and Pool. **More**, at the end of the bar, opens the AML, Status and Gas pages, the docs, and any tab that doesn't fit the window. The header holds the network menu, Help, Settings, the [notification bell](RECOVERY.md#backup-reminders), **Shield funds** and your wallet. The footer links to the Status and Gas pages and the docs. On a phone, the bottom bar shows Overview, Swap and Transfers, and **More** opens the other pages, including Settings, AML and Status.

On Swap, Shield and Transfers, a review or address replaces the form that opened it. Use Back on a phone or close the panel on a computer to return to your draft. When your recovery words still need a backup, a single [amber reminder](RECOVERY.md#backup-reminders) follows you across pages.

## Overview

Choose **Create account** for a private balance and a payment address. Choose **Restore account** for an existing account or **Try sandbox mode** to explore with demo funds. [Quickstart](GETTING_STARTED.md) covers device unlock and recovery.

With an account open, Overview shows the account's picture and name above your balance; the name opens **Accounts on this device** ([Several accounts](RECOVERY.md#several-accounts)). On unlock, the balance shows at once from the account's saved notes, with **Syncing balance…**, and updates in place when the sync finishes; a balance not known yet shows as loading, never as zero. Below it, **Your positions** has one row per asset with its balance, APY and yield, and **Shield**, **Unshield** and **Send** buttons. Unshield and Send are off while the balance is zero. Select an asset that has both an idle and an Aave vault to open a panel with **Earn with Aave**, **Stop earning**, **Shield** and **Unshield**.

**Projected balance**, in the positions heading, opens the growth view in the dock. Choose a period (6M, 1Y or 3Y) and a monthly contribution. The projection is an estimate at current rates, not a promised return. **Deposited positions and conversions** lists your Aave positions and converts a balance between idle and Aave.

## Shield

**Shield** moves funds into your private balance from a **Connected wallet** or through **My deposit address**. **Unshield** sends funds to a public wallet address. The address, asset and amount are public onchain in both directions. Your remaining SEAL balance stays private. See [Deposit](DEPOSIT.md) and [Withdraw](WITHDRAW.md).

**Withdrawal privacy** shows how hard a withdrawal made now would be to link to your funds, for when you choose to withdraw. It counts the notes that could hide the withdrawal (other people's deposits of that asset, and private actions, whose asset nobody can see) and the hours since funds of that asset last came into your account: your latest deposit, or else the latest payment or swap that brought it in. Your own change notes never restart the count. When neither is known, it uses the pool's last 24 hours. It says **More privacy if you wait**, **Getting more private** (5 notes and an hour) or **Strong privacy** (20 notes and 24 hours), with the numbers behind it and an info button that explains them, and offers common amounts. This is advice for your privacy only: you can withdraw at any time. **Pool activity** counts the deposits, private actions and withdrawals of the last 24 hours.

## Swap

**Swap** trades at the market price and **Limit** sets your price. Both use public liquidity. The order book and onchain fill show the pair, amounts and price without identifying who placed the order. **Private quotes** asks makers for a price and settles without publishing the pair or amounts. Select the info label in the Sell panel to see who learns what. See [Swap](SWAP.md).

## Transfers

Send privately to another SEAL account, reclaimable or direct, or pay by link. Receive at your SEAL address, and follow your sent and received transfers. See [Send & Receive](SEND.md).

## Activity

Activity has two tabs. **My activity** lists your own actions and orders, with dates. It comes from your account data, saved in this browser and in your account file, and makes no network request. **Pool activity** lists the latest 32 transactions of the pool: deposits, private actions and withdrawals, each linked to the network's explorer. Without an open account, Activity opens on Pool activity.

With an account open, pool activity reuses what the account sync already read. Otherwise the app reads it through your own RPC: backwards from the latest block in ranges under 2,000 blocks, stopping at 32 transactions, then one small read a minute. **Show older activity** lists earlier rows below a line; blocks that old need an RPC that still keeps them. The pool's totals come from its current state, so they need no old blocks. It reads only while Shield or Activity is open. To use your own RPC, set it in **Settings → RPC connection**.

Select one of your own rows, on either tab, to see what it was (a swap, limit order, private quote, send, payment link, withdrawal, deposit or conversion) with its amounts, status and transaction links. A row counts as yours only by an exact match with your account's records; anyone else's private action stays **Private action** and opens nothing.

## Pool

Pool shows the assets the pool holds, in token amounts and reference USD. **Idle and Aave vaults** opens a table of how each asset's balance splits between its idle position and its Aave position. Totals are read about two blocks behind the chain head, so a new deposit appears within seconds, and refresh every minute.

**[Pool stats](https://app.sealpool.app/stats)** opens a public page without unlocking an account. Pick 1 day, 7 days, 30 days or all time. For a single day, use the calendar to choose a UTC date. Volume adds public deposits and withdrawals, including withdrawal fees, at current reference prices. The table gives the exact amounts in each token. Internal vault moves, private payments and RFQ trade amounts contribute no volume. Total value locked (TVL) uses the idle and Aave balances at the displayed block for every date range.

**Private actions** counts the proofs classified as private in Pool activity, including both sides of a settled RFQ. The same person can act many times. See [withdrawal privacy](PRIVACY.md) for why the count cannot tell you the size of your anonymity set.

## AML

AML (`/?page=aml`, in **More**) makes a source-of-funds report about your own account, as a PDF proved with your account's key, and checks one someone gave you. Frontends with deposit screening enabled check each funding address in the report. [app.sealpool.app/verify](https://app.sealpool.app/verify) is the same check without an account. See [Proof of Funds](STATEMENTS.md).

## Status

Status (`/?page=status`, linked in the footer and the phone menu) shows whether the services the app depends on are working. It checks every 15 seconds and shows one summary: **All systems operational**, **Running with warnings** or **Service disruption**. Cards show:

- **Relayer**: whether the intent service answers, its response time, uptime, mode and pool;
- **Executor**: the balance, nonce and unconfirmed transactions of the account that pays gas for relayed actions;
- **Solver**: whether the reference solver is filling orders, its contract, filler address and balance;
- **Order book**: open orders, deferred actions and the last error, if any;
- **Chain RPC**: the response time and the age of the latest block;
- **Relayed actions · 24 h**: the outcomes of relayed actions over the last day;
- **Mirrors and sites**: the Tor and IPFS mirrors and the app, landing and docs sites, as the intent service's server reaches them. A mirror that is turned off shows **Off**; one not checked yet shows **Checking…**.

The browser checks the chain with the same RPC settings as the wallet. If a fallback RPC answers, the page shows **Running with warnings** and the latest block. If every eligible RPC fails, it shows **Service disruption**. A custom RPC stays private to your settings. The browser never switches from it to a public default.

The page also reads the relayer's public [status endpoints](../operations/SIMPLE_RELAYER.md#frontend-and-health), `/relay/health` and `/relay/checks`, with `/relay/info` as a backup for health. **Pool history** shows how far the relayer has indexed finalized logs. **Delayed** means the index has encountered a problem, even if the latest block is available. A rate limit or fallback on the public IPFS gateway also raises a warning. **Not configured** means the operator has left a site check disabled. The page shows only public information about the services.

## Gas

Gas (`/?page=gas`, linked in the footer) shows what each SEAL action costs to execute now on Ethereum and Base, from measured gas, current fees and the relayer's markup. On a testnet it shows mainnet prices. The review of an action simulates its exact cost.

## Settings

Settings is one column of sections:

| Section                      | What it holds                                                                                                                                                                                                 |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Your experience              | Payment sounds, appearance (System, Light or Dark), the seal animation and **Intent expiration**: 10 min, 30 min, 1 h, 24 h, No timeout or Custom                                                             |
| Protocol fees                | Current rates, caps and scheduled changes. **View pool** opens [Pool stats](https://app.sealpool.app/stats), where the rates match the displayed block.                                                       |
| Relayer status               | The configured relayer, its availability and a link to the [Relayer dashboard](https://app.sealpool.app/relayer).                                                                                               |
| Prices                       | **Portfolio values**: **On-chain only (your RPC)**, the default, or **Fast (Binance)**. Orders always use a fresh contract quote                                                                              |
| RPC connection               | A custom RPC URL, **Test connection**, **Save and reload** and **Use default RPCs**; an optional RPC with the full event history; and whether a new device starts from a relayer's copy of the pool's history |
| Account and backup           | Recovery words, account files, automatic backup, device unlock, auto-lock, **Lock**, **Restore** and **Look for missing payments**                                                                            |
| Clear account state and data | Removes every SEAL account from this browser; see [Backup & Recovery](RECOVERY.md#clear-account-state-and-data)                                                                                               |
| Pending service actions      | Shown only while a relayed action is unconfirmed                                                                                                                                                              |
| Advanced                     | A custom relayer, the gas station's RPCs and proof benchmarks for this device                                                                                                                                 |

Intent expiration sets how long new proofs and signed intents stay valid. It is also the default expiry of a new limit order.

## Relayed actions

When the intent service submits a send, withdrawal or conversion for you, the progress panel follows the service's own stages in four steps: **Process intent**, **Solver pickup**, **Execute** and **Confirm**. A line under the steps names the current stage, for example **Intent received**, **Waiting for a solver**, **Intent has been picked up by a solver**, **Transaction submitted · Waiting for confirmation** or **Verifying on-chain confirmation**. If execution is delayed, the panel says why, for example that the service needs more ETH for gas, and waits for the retry.

The app updates your balance only after it checks the confirmed transaction on the chain. If the service cannot be reached, the panel keeps the last known stage. That is not a rejection: do not submit the action again.

## Offline

When the browser loses its connection, the app shows an offline symbol in the header and a short notice: previously loaded information may be out of date. The app also detects a lost connection from requests that fail, not only from the browser's own signal. It checks again every 10 seconds and when you return to the tab. On reconnect, updates resume and images that failed to load are loaded again. Saving your account file and opening a saved account also work offline.
