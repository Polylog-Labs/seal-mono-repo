# Deposit

A deposit moves a supported token from your public wallet into your private SEAL balance. Lending assets can then earn variable Aave yield; custody assets do not earn lending yield.

The [Ethereum and Base contracts](../protocol/DEPLOYMENTS.md#mainnet) have registered positions. The hosted wallet uses Sepolia test tokens. The sandbox uses simulated balances.

> [!WARNING]
>
> Never transfer ETH or tokens directly to a pool contract. Use the deposit flow for the correct chain so the wallet can create and recover your private note. An address listed in the contract reference is not a personal deposit address.

## Make a deposit

1. Open your SEAL account and check the network. Back up your [24 recovery words](RECOVERY.md) on paper or in a PDF. The browser checks your backup before you can shield funds.
2. Choose **Shield funds** in the header, **Shield** on an asset in Overview, or the **Shield** tab on the Shield page.
3. Choose **Connected wallet** to fund SEAL from a wallet you connect here. To transfer from an exchange or another wallet, see [My deposit address](#deposit-addresses).
4. Choose a [supported asset](NETWORKS.md#support-by-network) and amount.
5. Review the asset, amount and fees. Approve token spending if requested and confirm shielding.
6. Wait for confirmation and account synchronization before using the balance.

Every transaction the app asks your wallet to send names your account's network, and the app reads the wallet's network again just before it asks. If the wallet was switched to another network meanwhile, in the wallet or in another SEAL tab, nothing is sent and the app asks you to switch back.

## Deposit address screening

**Screening is off by default on every frontend, including Vercel production.** Only `VITE_DEPOSIT_SCREENING=true` enables it. If the setting is missing or false, deposits and statements make no list requests. The pool contracts have no address list.

When enabled, the browser downloads the whole public [eth-labels dataset](https://github.com/dawsbot/eth-labels) filtered to the categories below, then checks funding wallets locally. The frontend refuses listed addresses before review and again before wallet approval or signing. If a refresh fails, it keeps using the last complete list. A fresh browser without a list must wait until one is available.

The list includes explorer categories for exploits, attacks, heists, phishing, scams and OFAC, plus account name tags containing “exploiter”. It applies across chains. A label can describe an address associated with an incident, including a compromised wallet. An exact address match says nothing about other wallets or the identity of their owners.

For exchange deposits, an enabled frontend checks the deposit address and any connected wallet. A relayer can [opt in separately](../operations/RELAYER.md#configure-deposit-screening) for sponsored deposits and for checking a derived address at registration and before sweeping. The original customer or sender of an external transfer can be unknown. Direct CLI deposits follow their usual path.

## Earning or idle

A deposit goes to the asset's Aave vault by default. The form says **Earns yield on Aave**: your deposit is supplied to Aave and starts earning. To hold the deposit without lending yield, choose **Advanced**, then **Idle** under **Shield into**. An asset without an Aave vault shows the choice at once. You can convert between idle and Aave later from **Deposited positions and conversions** on Overview, or from the asset's panel. See [Earn](EARN.md).

A sufficient existing approval can be reused. Some tokens require resetting an old approval first. Keep native gas for wallet-submitted approvals and deposits.

When the token supports permits and the selected intent service is online and
supports deposits, **ZK Intent Service** is selected by default to deposit
without ETH. You can opt out by choosing **Wallet** and paying gas in ETH;
the form keeps that choice while you edit the amount or asset. Review the
execution fee in the deposited token, then sign the deposit authorization and,
if needed, the token permit. Neither signature sends a wallet transaction. The
service pays network gas and deducts the authorized execution fee from the
gross deposit; the pool credits all of the remainder. An existing
allowance to the deposit adapter requires only the deposit signature.

Permit support belongs to a specific token contract and network. Ethereum
USDC, EURC, PYUSD, wstETH and XAUT accept standard EIP-2612 permits. DAI uses
a different, boolean authorization format; the standard permit flow must not
be used for it. USDT, WETH and WBTC use wallet approvals. The app verifies the
configured permit domain before requesting a signature.

On Sepolia, ETH, USDC, USDT, wstETH and EURC earn fixed test rates. WETH and WBTC support custody only. Get USDC, USDT and WBTC from [Aave’s testnet faucet](https://aave.com/docs/aave-v3/smart-contracts/testing-and-debugging). Wrap Sepolia ETH for WETH, or swap test USDC for wstETH and EURC. Check the [test token addresses](../protocol/DEPLOYMENTS.md#assets-and-positions) before depositing.

Keep the saved account data while execution is pending. If the page reloads or
the service response is interrupted, the app reconciles the saved intent with
the chain. Check or resume that intent before signing a replacement. Closing
the panel does not cancel an already submitted authorization.

## Deposit addresses

In a browser, check your paper or PDF backup before SEAL displays or registers a new deposit address. You can still check for and recover funds already sent.

On **Shield**, choose **My deposit address** and the asset. This address funds your own private balance. For a payment to another person, use [Transfers](SEND.md).

Send the selected asset on
the network shown, to the address. On Sepolia or a local fork send only test tokens, never real
funds or an exchange withdrawal. On an Ethereum mainnet release that enables exchange withdrawals,
you can also withdraw to it from an exchange, choosing Ethereum mainnet as the network.

What you send arrives in the asset's idle position, so it doesn't earn yield by default. Move it to
Aave from your balance when you want it to.

The address is your own, and it is the same on every device: it comes from your recovery words,
so a new phone shows the address your laptop showed, with nothing copied between them. A token
address (USDC, USDT, DAI) keeps working, so you can save it in an exchange's address book and send
to it again. An ETH address is for one deposit: once it is swept the screen shows your next one. The
browser remembers the address it showed, so the screen shows it at once the next time, and then
checks it against the network again.

SEAL tells your relayer about the address each time it shows it, and the relayer sweeps it into your
private balance once the funds arrive, for the fee. You need no wallet and no ETH for the sweep. Once
funds arrive, the screen follows them into your private balance.

By default the relayer watches a new, unfunded address for 24 hours after registration.
It can drop an unfunded watch earlier if it runs out of space. Once funded, the default
watch lasts 30 days from the latest registration or deposit. Reopen **My deposit address**
before using a saved address. If funds arrive after a watch expires, the screen lists
them under **Waiting to be swept**, tells the relayer again and offers a wallet sweep
for gas only.

If the relayer doesn't sweep deposit addresses, or can't be reached, the screen says so. The deposit
then waits at the address: sweep it yourself from any wallet on that network, paying only the gas,
or anyone can sweep it for the fee.

Rules:

- **Send only the token shown, on the displayed network.** ETH and WETH have separate positions. If you send the wrong token, use [deposit recovery](#recover-a-token-sent-to-the-wrong-deposit-address).
- **New deposit addresses use idle custody on every chain.** The factory requires a registered idle position and the wallet needs a supported fee schedule. To earn yield, convert after the sweep or deposit directly from your wallet into Aave.
- **An older address keeps its original terms.** If it deposits into Aave, you can still sweep it from a wallet through the original factory when the reserve accepts deposits. The relayer can finish an existing watch but won't register a new one for an Aave position.
- **A token address can be reused, and reuse is public.** Every deposit to one address is tied to the others on chain: anyone can see they went to the same place, and so can the exchange you withdrew from. Each token has one address, the same on all your devices. Any other address you were shown before still works, and every device finds what it received.
- **One ETH deposit per address.** The first sweep deploys a contract at the address. A wallet that estimates gas can still pay it, but a transfer with a fixed gas limit, as some exchanges send, fails and the sender keeps the ETH. So after each sweep the screen moves on to your next ETH address: send to the one it shows. WETH sent as a token is not affected.
- **Fee.** Whoever sweeps the address takes a fee, up to the cap in the address's terms (for example 3 USDC, and at
  most 2% of the deposit). Sweeping it yourself costs only gas.

The address is yours alone: it can only deposit into your private balance. Your recovery words find
every deposit made through it, even on a new device. The exchange sees where you withdrew to, as with
any withdrawal.

Asking the relayer to watch the address tells it the address and the internet connection you asked
from, so it could link addresses asked about from one connection. It learns nothing else about your
account: the sweep publishes the address and its terms on chain anyway.

Opening the panel also sends address and fee-term queries to your selected RPC: your first five
addresses for the asset, and five past the last one used. The provider can link queries from the
same connection. On Ethereum, a deposit appears as soon as the RPC sees it. A new address is only
given within five of an address whose deposit or sweep Ethereum has finalized, so the wallet may ask
you to wait for one. This keeps every address discoverable from your recovery words after a chain
reorganization.

What the browser remembers is the address it shows for each asset. It is encrypted with your
account's key, like the rest of the account's saved data, and it is not part of your account file:
another device derives the same address from your recovery words.

## When funds become available

A wallet confirmation prompt is not confirmation onchain. The app checks the confirmed deposit and its private records before making the balance spendable. Cached balances shown during synchronization cannot authorize spending.

Aave reserve capacity, liquidity and token restrictions can limit an operation. The app checks the transaction before submission, but an estimate cannot reserve future capacity.

## What is public

The deposit's submitting address, asset, amount and timing are public. Your private spending keys and account records stay encrypted. Depositing does not make the original wallet history disappear. See [Privacy](PRIVACY.md).

## Costs and payment addresses

Deposits carry no SEAL protocol fee, and none can be added later. Network gas and any authorized execution fees are separate; see [Fees & Costs](FEES.md).

A SEAL payment address is used inside SEAL. Sending an ordinary ERC-20 transfer to it does not create a private payment. Shield funds in your own account, then use [Send & Receive](SEND.md).

### Recover a token sent to the wrong deposit address

Open the account that issued the address, choose **My deposit address**, then **Recover a stuck deposit**. Enter the deposit address, the network where the funds arrived, the contract address of the token you sent (or `ETH`) and the wallet that should receive it. The app searches this account's first 500 addresses of every asset on your device; **Search further** goes on from there.

Select **Review recovery** and check the asset, full balance in base units and destination. Connect a gas-paying wallet on the same chain and select **Confirm recovery**. The account signs locally with the per-address recovery key. The gas-paying wallet submits the transaction to the factory and the recovery fee is zero. The factory can deploy the deposit address during recovery. For the token assigned to the address, use the ordinary sweep.

A deposit address does not depend on the network. Where the deposit-address contract is deployed at the same address on another network, your address exists there too, and a token sent on the wrong network lands at it. To recover it, choose **Another network**, connect a wallet and switch it to that network. The app reads and simulates the recovery there through that wallet and signs it for that network with the address's recovery key. Only addresses from the newer deposit-address contract can be recovered on another network, and only where that contract is deployed. Otherwise the funds can't be recovered there now, and the app tells you so before you confirm. The asset the address was issued for (ETH for an ETH address) is swept instead, into your private balance on that network, when that network's pool takes the asset: leave **Send it to** empty, and your wallet sends the sweep with no fee. Your account finds the note when you open it on that network. Where that network's pool doesn't take the asset, it can't be recovered there now. The installed SEAL app doesn't offer **Another network**, because its built-in wallet stays on your account's network: open the account in a browser with an Ethereum wallet instead.
