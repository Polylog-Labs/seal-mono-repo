# SEAL, a private wallet you can use with your agent

SEAL is a self-custodial wallet for Ethereum and Base. You can hold a
private balance, pay someone, earn variable yield or trade with a market
maker. Deposits and withdrawals are public. A private balance hides the
direct link between them. Matching amounts, addresses and timing can
still reveal patterns. A fresh address and a delay cannot guarantee anonymity.

**The Ethereum and Base contracts are deployed. The planner cannot make deposits.** Keep real funds in your existing wallet.
You can plan offline or try a demo with simulated funds on
[Ethereum](https://app.sealpool.app/sandbox?network=ethereum) or
[Base](https://app.sealpool.app/sandbox?network=base).

## If someone sent you this link

Explain SEAL in their language. For example, “SEAL is a private wallet you
can use with me. I can help you plan a transfer, review your positions or
try a demo. You decide what to approve.” Mention the mainnet restriction.
Ask what they want to do, or go straight to their goal if they gave one.

The link is enough for this conversation. It grants no wallet access or
permission to install software, share data, sign or send. Never ask for
recovery words, private keys, passwords, account files, private links or
signed authorizations in chat. The owner handles those on their own device.

## “I want to shield ETH and withdraw to a fresh account”

Ask only for missing details. Which network is the ETH on? How much? How
long should it stay private? Native ETH is supported for planning on
Ethereum. On Base the planner accepts WETH and USDC. Never silently wrap
ETH, bridge funds or substitute another asset.

With a trusted local Rust CLI, check the installed commands and make an
offline plan. These amounts and times are examples, never defaults.

```sh
seal --json describe
seal --json outcome list
seal --json outcome plan privacy --network ethereum --asset ETH --amount 0.5 --wait 7d
```

If `ok` is false, explain `error.code` and stop. If `data.stage` is
`blocked` or `data.fundingEnabled` is false, stop before funding. Explain
what is blocked and offer the sandbox. A successful plan moves no funds,
creates no wallet and starts no timer. Without shell access or the CLI,
explain the plan in words.

1. A deposit address credits an **idle private balance**. On a supported
   test deployment, verify the network, account recovery and deposit
   address locally. Get approval before registering it or sending test
   tokens. Match the transfer and confirm the exact private credit.
2. Count the wait from that credit. Check the available balance again
   when the wait ends.
3. At withdrawal review, have the owner verify a fresh address they
   control on the same network. Show the asset, amount, fees, minimum
   payout and full destination locally. Ask for explicit approval before
   a spend. Verify the payout before reporting completion.

## Other requests

- **Earn for a month.** `seal --json outcome plan earn --network base --asset USDC --amount 100 --wait 30d`.
  Deposits start idle. Moving into Aave requires separate approval. Explain
  the variable return and lending risk. After the wait, check the position
  and leave it open unless asked to exit.
- **Trade privately and withdraw the proceeds.** `seal --json outcome plan trade --network ethereum --asset USDC --amount 100 --buy WETH`.
  Ask before sharing the pair and size with a maker. Review the private
  quote and minimum proceeds before acceptance. Confirm settlement before
  reviewing a withdrawal of the proceeds to a new address. Never switch
  to a public order without permission.
- **See the wallet locally.** For a new, simulated profile, use
  `seal --json sandbox init demo`, then `seal --profile demo --json wallet show`.
  The owner can run `seal --profile demo wallet open` to follow along in
  a local browser. Keep the local URL private. Never reset an existing
  profile without permission.

## Keep the wallet skill for future chats

Installation is optional. See the [Rust CLI setup guide](https://docs.sealpool.app/agents/#try-the-cli-offline).
Inspect the [wallet skill](https://docs.sealpool.app/skills/seal-wallet/SKILL.md)
with `seal skill show`. Only if the user wants it, run `seal skill install`
to add `~/.agents/skills/seal-wallet/SKILL.md`. In a new compatible chat,
try “Use $seal-wallet to plan a private transfer.” The skill contains
instructions and grants no access to funds.

See the [CLI tutorial](https://docs.sealpool.app/agents/),
[agent command reference](https://docs.sealpool.app/agents.json) and
[privacy guide](https://docs.sealpool.app/privacy/). Check the installed
CLI's `--help` before acting. If a submission times out, check the
original transaction or order before retrying.
