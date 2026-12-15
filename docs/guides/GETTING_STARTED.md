# Quickstart

Open a SEAL account, deposit, and make your first private payment or swap. It takes a few minutes in
the sandbox, which needs no wallet and no tokens.

> [!NOTE]
>
> **SEAL runs on testnet only. Mainnet is not live.** The
> [sandbox](https://app.sealpool.app/sandbox?network=ethereum) submits no blockchain transactions.
> It uses demonstration balances and local proofs. Use [Sepolia](../operations/SEPOLIA_SANDBOX.md) for onchain testing.

## The basic flow

1. Open the [sandbox](https://app.sealpool.app/sandbox?network=ethereum), or open Sepolia in the
   [application](https://app.sealpool.app/).
2. Set up your account and save its [recovery file](RECOVERY.md).
3. [Deposit](DEPOSIT.md) a supported asset. Deposits are public.
4. [Earn](EARN.md), [send and receive](SEND.md), or [swap](SWAP.md).
5. [Withdraw](WITHDRAW.md) to a public wallet when you want to leave SEAL, subject to liquidity and
   token rules.

## Your account

Choose **Get started** beside **Open an account**. On a supported phone you can use a passkey
such as **Face ID** without setting a SEAL password. You can also use a device password on any
device. Once your account is ready, choose
**Do this later** to explore. Before receiving money, save your recovery PDF offline. Open the PDF
and enter the six-digit setup code in SEAL. The check happens on this device.

Your 24 recovery words let you restore on another device. Keep an up-to-date encrypted backup too,
since some incoming payments need additional data. See [Backup & Recovery](RECOVERY.md).

> [!WARNING]
>
> Nobody can recover your account for you, including the SEAL team. Save the recovery file somewhere
> safe and check it before you deposit.

Your browser generates your 24 recovery words, and every key comes from them, not from a wallet.
Choose **Receive** to view your SEAL payment address. Connect any supported EVM wallet for direct or
permit deposits. Connecting, switching or disconnecting it keeps the same SEAL address and balances.

One browser can keep several SEAL accounts, each with its own words, device password and account
file. Switch between them from the account name on Overview; see
[Several accounts](RECOVERY.md#several-accounts).

Hiding a balance is a display preference, not a lock. The account locks after a period without
activity (20 minutes by default; moving the pointer, scrolling, typing or touching the screen all
count as activity) and when the browser closes. To lock it now, choose
**Settings → Account and backup → Lock**.

## Where things are

Deposit from the header or from an asset's row on Overview. Swap and Transfers each have a
page. The intent service can submit sends, withdrawals and conversions and pay their gas. Swaps and
limit orders go to the order hub, and solvers fill them. Private quotes come from makers.

The [Tour of the App](APP_TOUR.md) walks through every page, and
[Networks & Assets](NETWORKS.md) lists what each network supports.

## Before relying on the account

Read [Privacy](PRIVACY.md), save and test your [backup](RECOVERY.md), and check
[Risks & Security](RISKS_SECURITY.md).
