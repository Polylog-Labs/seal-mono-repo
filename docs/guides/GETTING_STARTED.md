# Quickstart

Open a SEAL account, deposit, and make your first private payment or swap. It takes a few minutes in
the sandbox, which needs no wallet and no tokens.

> [!NOTE]
>
> **The hosted wallet uses Sepolia.** The [Ethereum and Base pools](../protocol/DEPLOYMENTS.md#mainnet)
> are deployed separately. Keep real funds out of the hosted wallet and sandbox. The
> [sandbox](https://app.sealpool.app/sandbox?network=ethereum) submits no blockchain transactions.
> It uses demonstration balances and local proofs. Use [Sepolia](../operations/SEPOLIA_SANDBOX.md) for onchain testing.

## The basic flow

1. Explore the [sandbox](https://app.sealpool.app/sandbox?network=ethereum) with demo funds, or open Sepolia in the [application](https://app.sealpool.app/).
2. For Sepolia, create or restore a SEAL account and [back up the 24 recovery words](RECOVERY.md).
3. [Shield](DEPOSIT.md) a supported asset to move it into your private balance. This deposit is public.
4. [Earn](EARN.md), [send and receive](SEND.md), or [swap](SWAP.md).
5. [Unshield](WITHDRAW.md) to move funds to a public wallet, subject to liquidity and token rules.

## Your account

Your account holds your private balance and gives you a SEAL payment address. Choose
**Create account** without connecting a wallet or entering an email. To use an existing
account, choose **Restore account**.

On supported browsers, choose a passkey or a password just for SEAL. The Mac app offers
Touch ID when available. The iPhone app requires a six-digit PIN and offers optional
biometric unlock. Your chosen method unlocks your account on this device.

Your 24 recovery words restore the account on a new device. Write them down in order and
check three words, or save the PDF offline and check its setup code in your browser.
**Do this later** lets you explore first. The amber reminder brings you back to this step.
Keep a current encrypted account backup too, since some incoming payments need additional
data. See [Backup & Recovery](RECOVERY.md).

> [!WARNING]
>
> Nobody can recover your account for you, including the SEAL team. Keep your 24 words
> private and check your backup before receiving funds.

Choose **Receive** to view your SEAL payment address. Connect any supported EVM wallet for direct or
permit deposits. Connecting, switching or disconnecting it keeps the same SEAL address and balances.

One browser can keep several SEAL accounts, each with its own words and account
file. Select the account name on Overview to switch between them. See
[Several accounts](RECOVERY.md#several-accounts).

Hiding a balance is a display preference, not a lock. The account locks after a period without
activity (20 minutes by default; moving the pointer, scrolling, typing or touching the screen all
count as activity) and when the browser closes. To lock it now, choose
**Settings → Account and backup → Lock**.

## Where things are

Choose **Shield funds** in the header or **Shield** on an asset’s row in Overview. Swap and Transfers each have a
page. The intent service can submit sends, withdrawals and conversions and pay their gas. Swaps and
limit orders go to the order hub, and solvers fill them. Private quotes come from makers.

The [Tour of the App](APP_TOUR.md) walks through every page, and
[Networks & Assets](NETWORKS.md) lists what each network supports.

## Before relying on the account

Read [Privacy](PRIVACY.md), save and test your [backup](RECOVERY.md), and check
[Risks & Security](RISKS_SECURITY.md).
