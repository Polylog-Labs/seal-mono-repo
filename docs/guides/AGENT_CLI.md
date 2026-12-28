# SEAL for agents

SEAL is a private wallet for Ethereum and Base. You can use it with your
agent to plan a transfer, check a balance or review a trade. Copy this
link into a chat with an agent that can open links. No skill is required.

[docs.sealpool.app/agents.json](../public/agents.json)

> I want to shield 0.5 ETH on Ethereum, wait a week and withdraw to a
> fresh address I control. Show me what becomes public and where I'll
> need to approve. Plan only.

**The Ethereum and Base contracts are deployed. The planner cannot make deposits.** Keep real funds in your wallet. The planner
works offline. Try [Base](https://app.sealpool.app/sandbox?network=base) or
[Ethereum](https://app.sealpool.app/sandbox?network=ethereum) with demonstration
funds, or follow the test-token instructions below.

## Use the wallet skill again

A skill gives a compatible agent reusable instructions. It grants no
wallet access. A browser demo needs no install. To run CLI commands, the
agent needs a local SEAL binary and permission to use it.

After [building the CLI](#try-the-cli-offline), inspect the bundled
[SEAL wallet skill](https://docs.sealpool.app/skills/seal-wallet/SKILL.md). Run the
second command only if you want to keep the skill.

```sh
seal skill show
seal skill install
```

This creates `~/.agents/skills/seal-wallet/SKILL.md` for
[Codex](https://developers.openai.com/codex/skills/). For another agent
that supports [Agent Skills](https://agentskills.io/specification),
use `seal skill install --dir PATH` with its skills directory. The CLI
never replaces an existing file. In a new chat, try “Use `$seal-wallet`
to help me shield ETH.” Keep passwords, private keys and recovery words
out of chat.

## Choose an outcome

### Keep a private balance, then withdraw

```sh
seal --json outcome plan privacy --network ethereum \
  --asset ETH --amount 0.5 --wait 7d
seal --json outcome plan privacy --network base \
  --asset USDC --amount 100 --wait 7d
```

Native ETH in this example is on Ethereum. The Base planner supports USDC
and WETH. Check the network and token before continuing.

Your deposit arrives in **idle** custody. The hold starts when the private
credit arrives. When the time is up, check the available balance and review
the withdrawal amount, minimum payout, destination and gas. Verify the
actual [payout](WITHDRAW.md). Deposits and withdrawals are public. A delay
cannot guarantee [anonymity](PRIVACY.md).

### Start earning and check later

```sh
seal --json outcome plan earn --network ethereum \
  --asset USDC --amount 100 --wait 30d
```

Wait for the idle credit first. A lending reserve can freeze or fill up
between receipt and sweep. Review a separate conversion of the credited shares
to the same token’s [Aave position](EARN.md). If the reserve cannot accept
them, leave the balance idle. After conversion, compare the redeemable
value now and at the end of the hold. Rates vary and capital is at risk.

### Trade privately and withdraw the proceeds

```sh
seal --json outcome plan trade --network base \
  --asset USDC --amount 100 --buy WETH
```

On supported test deployments the CLI can request a [private quote](SWAP.md#private-quotes)
from one configured maker for a swap between two idle assets.
Ask before sharing the pair and size with the maker. Stop if a private
quote is unavailable or expires. Switching to a public order changes
what others can see. After settlement, verify the new note and review
a withdrawal of just the proceeds to a fresh address you control on the
same network. Verify the full destination separately with the owner.

A plan shows the steps. It does not create an account, set a timer or move
money. In JSON, `ok: true` means the command succeeded. A plan with
`stage: "blocked"` or `fundingEnabled: false` must stop before funding.

## Try the CLI offline

From a trusted checkout of the SEAL repository, with the Rust toolchain
installed, run these commands from the repository root.

```sh
cargo +1.94.1 build --release --locked --manifest-path seal-cli/Cargo.toml
export PATH="$PWD/seal-cli/target/release:$PATH"
seal --json --version
seal --json describe
seal --json outcome list
```

Try a local payment review using simulated funds. This sandbox is independent
of the browser sandbox.

```sh
seal --json sandbox init demo
seal --profile demo --json balance --asset USDC
seal --profile demo --json payment send --from USDC:aave \
  --amount 10.50 --to @alex --request-id lunch-42
```

Read `totalDebit` and `next`. With approval, execute the returned operation
ID in the same sandbox. If a response is lost, look it up by request ID.

```sh
seal --profile demo --json operation show --request-id lunch-42
```

### Watch the agent locally

An agent can read positions, open orders and recent activity in a single
call. Add `--include-closed` to see past orders or `--limit 0` to omit
activity. This command runs without a browser.

```sh
seal --profile demo --json wallet show
```

To watch changes yourself, open a second terminal on the same computer.
Launch the read-only wallet for this sandbox or, after selecting your live
wallet, omit `--profile demo`.

```sh
seal --profile demo wallet open
```

The tab refreshes balances, held shares, open orders and recent activity as
the agent works. A saved order may still be unpublished. An RFQ reservation
alone cannot prove a trade settled. Check the incoming balance too.
Keep the terminal running. The opening link works once. Use Pause to read
the current snapshot and Resume to follow changes. Closing the tab leaves
the server running. Ctrl+C ends the session, which lasts 30 minutes by
default. Keep the link on the same device. Never send it to the agent or
share the port.

## Fund a test account from another wallet

Use **test tokens only** on the same network. Never send real tokens from
Base or Ethereum to a test address. SEAL does not bridge assets.

1. **Check the deployment.** From the repository root, select the trusted
   Sepolia configuration or your own supported local fork. Confirm the
   configured pool, chain ID, token contract and decimals. Stop on any mismatch.

   ```sh
   export SEAL_CONFIG="$PWD/config/sepolia/testnet-config.json"
   seal --json doctor --check-rpc
   seal --json capabilities
   seal --json positions
   ```

2. **Prepare the SEAL account locally.** The owner supplies a test signing
   key file through `SEAL_KEY_FILE` and chooses a private `SEAL_DB` path.
   For a new account, run `seal --json account new --words-out FILE` in
   a trusted terminal. Save and verify the [recovery backup](RECOVERY.md).
   Never paste keys, recovery words, private files or payment links into chat.
   An agent must only use `--recovery-verified` after the owner confirms this.

3. **Review the idle address.** Check the fee cap, gross amount and
   [deposit-address rules](DEPOSIT.md#deposit-addresses). The RPC can see
   address lookups. The amount here is decimal USDC before fees.

   ```sh
   seal --json deposit-address review --asset USDC \
     --amount 100 --recovery-verified
   ```

4. **Register the watch.** Use `address`, `index` and `reviewId` from the
   review. An agent can inspect `next[0].args` and pass that array to
   `seal --json` after approval. Registration shares the address terms
   with the selected relayer. It does not fund the address.

   ```sh
   seal --json deposit-address register --asset USDC \
     --amount 100 --address ADDRESS --index INDEX \
     --review-id REVIEW_ID --recovery-verified
   ```

5. **Send once.** Only continue with an active watch and an explicit
   `fundingRequest`. Verify the source wallet, network, token contract, exact
   amount, gas and full destination before authorizing the wallet transfer.
   For USDC, `fundingRequest.transaction` calls the token contract’s
   `transfer` with the deposit address and integer amount. For ETH, it sends
   value directly to the deposit address. Check the decoded transaction and
   the watch expiry before signing. Save the transaction hash.
   A `SEAL_` payment address and the pool contract
   cannot be used as wallet deposit addresses.

6. **Follow the money.** Match the original transfer and the new sweep to
   the new private idle credit. A previous sweep on a reusable token address
   does not count. If a sweep is delayed, check the same address and transfer.
   Never send again on timeout. The [app](DEPOSIT.md#deposit-addresses) can
   also re-register a watch and sweep from a wallet.

   ```sh
   seal --json deposit-address status --asset USDC \
     --address ADDRESS --index INDEX --transfer TX_HASH --amount 100
   seal --json balance --asset USDC --notes
   ```

   Repeat the status check for `awaiting_transfer` or `awaiting_sweep`.
   Stop for `needs_review`, for example when several transfers were swept
   together. `credited` identifies the recovered note at the current head.
   Check the original payer, confirmations and `credit.available` before
   using the credited shares. For ETH use a plain wallet
   transfer and review a new address after each sweep.

### Sweep with a wallet

Choose this route explicitly if the owner wants to pay gas and skip
registration. The wallet makes two separately approved transactions.
Use the same recovery and deployment checks as above.

```sh
seal --json deposit-address review --asset USDC \
  --amount 100 --via wallet --recovery-verified
```

An empty address yields an unsigned `fundingRequest`. Verify it and send
once. If funds are already waiting, skip funding. Check the original
transfer without contacting the relayer.

```sh
seal --json deposit-address status --asset USDC --address ADDRESS \
  --index INDEX --transfer TX_HASH --amount 100 --chain-only
seal --json deposit-address sweep --asset USDC --address ADDRESS --index INDEX
```

Review the sweep only while funds are waiting. The command simulates
depositing the **entire** waiting balance into the account’s idle position
with a zero sweep fee. Verify the factory, amount, expected shares and gas
before authorizing `sweepRequest.transaction` with a wallet. Recheck
`status` using the **original funding hash**. If another sweep wins the
race, check the actual fee and credit instead of sending more tokens.

## Review the next action

Resume from a specific deposit with `outcome check`. Supply the original
amount, address, index and transfer hash. Replace `COUNT` with the owner's
required confirmations for the private credit. These examples use test
USDC. Choose just one outcome.

```sh
seal --json outcome check privacy --asset USDC --amount 100 \
  --address ADDRESS --index INDEX --transfer TX_HASH --confirmations COUNT --wait 7d
seal --json outcome check earn --asset USDC --amount 100 \
  --address ADDRESS --index INDEX --transfer TX_HASH --confirmations COUNT --wait 30d
seal --json outcome check trade --asset USDC --amount 100 \
  --address ADDRESS --index INDEX --transfer TX_HASH --confirmations COUNT --buy WETH
```

- **Privacy.** `holding` reports seconds left from the idle deposit's block
  time. Run the same check again later. The CLI does not start a timer.
- **Earn.** Review a conversion first. An unavailable reserve means the
  funds stay idle. After conversion, run the same `outcome check earn`
  with the original transfer. It follows this credit to the confirmed
  Aave deposit and counts the hold from that block. Repeat after
  `data.hold.endsAt`. At `complete`, report the redeemable amount and
  change in token base units. Gas is separate. The position stays open.
- **Trade.** Review the private quote route below. A `handoff` means the
  CLI cannot take this route. Stop and explain the available options.
  Never switch to a public order automatically.

Stop on `blocked` or `needs_review`. Wait on `confirming`. When
`ready_for_review`, use `data.next[0].args` with `seal --json`. Replace
`DESTINATION` with an independently verified address. Keep the returned
`--from-note LEAF:COMMITMENT` in both review and execution. It identifies
the exact credit even when a later deposit has the same amount.

Use the actual **net credited shares**. The legacy wallet commands accept
integer shares. Aave shares and decimal token amounts are different units.
For an owner-approved test account, substitute the verified position IDs,
shares and recipient to preview a conversion or withdrawal.

```sh
seal --json convert IDLE_POSITION AAVE_POSITION SHARES --from-note LEAF:COMMITMENT
seal --json withdraw IDLE_POSITION SHARES --from-note LEAF:COMMITMENT --recipient DESTINATION
```

Inspect `seal --json describe COMMAND` before each action. Check fees and
minimum outputs and get separate approval before executing. Sandbox request
IDs only cover simulated payments. Live `exit` and `fees claim` submit by
default, and `rfq leg` may spend gas. Keep the owner’s signer under their
control. An agent with access to a signing key can act with its authority.

### Request and settle a private quote

From `outcome check trade`, use the suggested arguments to review the
sale. `MAX_SALE` is a decimal token amount. The CLI rounds down to two
significant digits like the app. Check the amount left in the wallet.

```sh
seal --json rfq makers
seal --json rfq quote --from SELL --buy BUY --amount MAX_SALE --from-note LEAF:COMMITMENT
```

1. **Share the request.** Confirm the maker and sale size with the owner.
   Only then repeat the review with `--request --review-id REVIEW_ID`.
   This shares the pair, rounded amount and a fresh receive precommitment
   with the maker. Stop if there is no offer.
2. **Review the offer.** Compare the net proceeds to a price checked
   independently. Inspect the expiration, fees and possible onchain root
   commit paid by the signer. A quote can expire during review.

```sh
seal --json rfq accept TRADE_HASH
```

3. **Approve the exact trade.** For this hash only, add `--min-receive
MINIMUM --execute` after approval. Use a minimum in decimal units of the
   asset being bought. Save the hash first. A lost reply or `submitted`
   does not prove settlement. Check the original hash before taking any
   further action.

```sh
seal --json rfq status TRADE_HASH --confirmations COUNT
```

4. **Withdraw the proceeds.** Wait for `settled` with an available credit.
   Preserve the new `--from-note` from the withdrawal review. Verify the
   fresh address and minimum payout separately before asking the owner to
   sign. Check the destination balance and report any unsold funds.

## Transfer your account file

Do this yourself in a trusted terminal. The standard account file is already
encrypted with a key derived from your recovery words. Add a separate
transport password when moving the file between devices.

```sh
seal account export backup.seal.age --password
```

Choose a long, unique password at the hidden prompt. Send only the `.age`
file. Share the password through a separate private channel. Keep the
24 words offline. On the new device, restore the same account with those
words, choose the same deployment and import the file in memory.

```sh
seal account import backup.seal.age --password
```

To protect an existing app export or remove the extra password before
[restoring in the app](RECOVERY.md#restore-on-a-new-device), either command
works offline. Choose a new output filename each time.

```sh
seal account encrypt account.seal --output transfer.age
seal account decrypt transfer.age --output restored.seal
```

The restored file still needs your original words. Keep the old backup
until you have checked your balances and pending orders on the new device.
