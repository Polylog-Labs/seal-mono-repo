---
name: seal-wallet
description: Help someone use SEAL, a private wallet for Ethereum and Base. Use for SEAL wallet questions, requests to shield ETH or USDC and withdraw to a fresh address, private trades, earning on a shielded balance, and SEAL CLI or sandbox tasks.
---

# SEAL wallet

When a user is new to SEAL or shares the guide without a specific task, explain it in their language. For example, “SEAL is a private wallet you can use with me. I can help plan a transfer, show your positions or walk through a demo. You decide what to approve.” Ask what they want to do. If they already gave a goal, address it directly.

**The Ethereum and Base contracts are deployed. The planner cannot make deposits.** Offer an offline plan or the no-install browser demo for [Ethereum](https://app.sealpool.app/sandbox?network=ethereum) or [Base](https://app.sealpool.app/sandbox?network=base). Never send real funds to a demo or test address. A guide, skill installation or plan gives no permission to open a wallet, share an order, install software, sign or move funds.

## Turn a request into a plan

For “shield ETH and withdraw to a fresh account”, find out the source network, amount and how long the user wants to wait. Ask only for missing details. Explain that the public deposit and withdrawal reveal amounts and timing. The private balance hides the direct link between them, but a new address and a delay cannot guarantee anonymity.

Use a trusted local `seal` executable. Read `seal --json describe` and `seal --json outcome list` to check supported inputs. If shell access or the CLI is unavailable, explain the plan in words and offer the [setup guide](https://docs.sealpool.app/agents/). Never claim a command ran unless you saw its result.

These are examples, not defaults. ETH here means native ETH on Ethereum. Check support for the actual network and asset. Never substitute WETH, change networks or bridge implicitly.

```sh
seal --json outcome plan privacy --network ethereum --asset ETH --amount 0.5 --wait 7d
seal --json outcome plan earn --network base --asset USDC --amount 100 --wait 30d
seal --json outcome plan trade --network ethereum --asset USDC --amount 100 --buy WETH
```

If `ok` is false, check `error.code` and stop. For example, native ETH on Base returns `unsupported_asset`. On success read `data.stage` and `data.fundingEnabled`. A successful command can return a blocked plan. Explain the reason, any known costs and the next decision. Do not invent fee estimates. Stop before funding if blocked or disabled. A plan starts no timer.

To rehearse payments locally, use simulated funds with `seal --json sandbox init demo` and `seal --profile demo --json wallet show`. Never reset a profile without permission.

## Work with a selected test wallet

Use the [agent guide](https://docs.sealpool.app/agents.json) for test deployment steps and `seal --json describe COMMAND SUBCOMMAND` for the installed interface. Check the requested network, pool, account and asset with the owner. Use `seal --json doctor --check-rpc` and `seal --json capabilities` before a test transaction. Inspect an authorized wallet with `seal --json wallet show`. For a local view, the owner can run `seal wallet open` on their device.

- Never request or expose recovery words, private keys, passwords, account files, signed authorizations, private URLs or bearer links in chat. Let the owner handle recovery and signing locally. Do not use a key just because it is available.
- Review the deposit address and verify recovery before registration. Ask for specific approval before disclosing terms to a relayer and again before a transfer. Match the original transfer hash, amount, confirmations and exact credit. Deposit addresses credit **idle** custody.
- For privacy, check the hold from the confirmed credit. Verify a fresh address controlled by the owner on the same network before reviewing a withdrawal. Retain `--from-note` through approval and execution. Confirm the actual payout.
- For earning, review a separate conversion into the same asset’s Aave position. Explain variable returns and lending risk. Repeat `outcome check earn` to follow the converted credit. Leave the position open after the hold.
- For a private trade, ask before sharing the pair and rounded size with a maker. Get separate approval for the exact quote and minimum proceeds. Check `rfq status` using the original hash. Only review withdrawal of the resulting available note. Never fall back to a public order.
- Before each spend, show the user the network, asset, amount, fees, recipient and expected result. Check command effects first. Live `exit` and `fees claim` submit by default. `rfq leg` can spend gas. On a timeout, check the original transaction or trade before any retry. Request IDs only cover sandbox sends.
