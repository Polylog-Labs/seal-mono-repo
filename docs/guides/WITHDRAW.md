# Withdraw

Return funds from SEAL to a public wallet. The withdrawn assets, amounts, destination and transaction timing become public.

## Make a withdrawal

1. Open **Shield → Unshield** to move funds from your private SEAL balance to a public wallet.
2. Choose an asset and enter an amount. Use **MAX** to unshield the available balance of the selected position.
3. Enter and verify the public destination address on the selected network.
4. Review the amount received, who pays it out, gas and any intent service charge. Withdrawals carry no SEAL protocol fee.
5. Generate the proof locally, submit, and wait for confirmation.

Start from **Unshield** on an asset's row in Overview, or from the **Unshield** tab on Shield, where **Withdrawal privacy** shows how hard a withdrawal now would be to link to your funds, and common amounts ([Shield](APP_TOUR.md#shield)). **Unshield** on a row starts from your Aave balance of that asset when you hold one, because Aave then pays it out in one step.

## Who pays it out

The address receives an ordinary transfer from the SEAL pool, whichever balance the withdrawal comes from. The review shows it as **Paid out by**.

- **Aave balance.** The pool redeems your shares at Aave into its own address, checks that the exact amount arrived and sends it to you in the same transaction. Aave's own `Withdraw` event names the pool as both the user and the receiver.
- **Idle balance.** The pool sends the tokens it holds.
- **ETH.** ETH is paid as ETH. If the address can't take ETH, the pool holds the amount for that address and the receipt says so. Connect that address as your funding wallet and choose **Claim ETH**, or call the pool's `claim` from it. If the address can't send a transaction, such as a contract, a pool deployed with `claimFor` lets anyone send the ETH there with the transaction's full gas. The ETH goes only to that address. The current Sepolia pool does not have `claimFor`, so don't withdraw ETH on it to a contract that can't take ETH.

### What this shows

The withdrawal is public: the pool logs the address, the position and the amount, and the transfer comes from the pool, so anyone can see that the funds came from SEAL. What stays private is which earlier deposit or payment funded it.

## Receive WETH as ETH

ETH has its own balance in the pool and is always paid out as ETH. A WETH balance is paid out as WETH. When you withdraw WETH to your connected wallet, you can tick **Receive as ETH**. The review then shows **Receive as: ETH · your wallet unwraps it afterwards**. After the withdrawal confirms, your wallet asks you to confirm one more transaction. It unwraps exactly the WETH that arrived. That transaction is public and pays gas from the wallet. Make sure an address you withdraw WETH to accepts WETH, because some exchange deposit addresses credit only ETH.

## Larger and relayed withdrawals

A withdrawal never spends a reclaimable payment you haven't claimed yet, because its sender could see the withdrawal. When the amount needs one, the review becomes **Refresh your note first**: one private step, with its own fee, that turns it into an ordinary note, and then the withdrawal's own review opens. One withdrawal spends at most two notes of a balance; to withdraw more at once, combine them first ([Your notes](SEND.md#your-notes)). Larger selections may need several transactions, each with its own confirmation and costs.

Direct wallet submission needs native gas and publicly identifies the submitting wallet. An intent service can pay gas and receive the reviewed fee from withdrawn assets. While it handles a relayed withdrawal, the progress panel shows its stages; see [relayed actions](APP_TOUR.md#relayed-actions). See [Fees & Costs](FEES.md).

## Availability and failures

Withdrawals require recoverable private records, a valid proof, available backing liquidity and transferable tokens. Token restrictions or an impaired Aave reserve can block an exit. A failed atomic withdrawal preserves its unspent inputs, but gas may still be charged.

If the response is lost, check the transaction or intent service status before trying another spend. Earlier confirmed withdrawals in a sequence remain complete if a later transaction fails.

The pool manager cannot switch user assets into a forced recovery mode. If an upstream market or token blocks withdrawal, the failed transaction preserves the private inputs so the owner can retry when underlying access returns. See [Risks & Security](RISKS_SECURITY.md).

## After withdrawing

Keep a current [backup](RECOVERY.md) for remaining balances and account keys. A public withdrawal does not erase earlier blockchain activity or guarantee anonymity. See [Privacy](PRIVACY.md).
