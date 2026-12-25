# Send & Receive

Send assets between SEAL accounts without publishing the private payment's asset or amount. The recipient needs a SEAL account, or a payment link; a public wallet address alone cannot receive a private payment. A SEAL address is the same on every network, and a payment arrives on the network where it was sent.

## Your address

Open **Transfers → Receive → My private address**. The dock shows your payment address as five QR codes in turn, with **Copy** for the complete address: `SEAL_` followed by about 1,750 letters. Its last letter and a checksum inside it catch a typo or a cut-off copy, and the app names which check failed. Everywhere in the app an address appears as its color identicon with a lock (a private SEAL address), and as a contact's name when one is known, rather than the raw string.

Each account has one payment address. Share it as often as you like: each payment to it is a separate private note, and spending, swaps and withdrawals all use it. It takes both kinds of payment described below. It comes from your recovery words, so every device that restores the account has the same address.

An address is too long for one QR code that a laptop camera can read off a phone's screen, so the app splits it into five smaller codes and plays them in turn. The payer scans them with the camera button on SEAL's Send. The codes can be read in any order, and the scanner shows how many it has. Hold the phone still in front of the camera until all five are read. The codes stay still if your device is set to reduce motion; use the arrows to step through them, or the pause button to stop them. A phone's own camera app reads one code at a time and cannot put the five together. For anyone not scanning in SEAL, use **Copy link** or **Share link**: the link opens Send with your address filled in.

## Send a payment

1. Open **Transfers** and stay on the **Send** tab, or choose **Send** on an asset's row in Overview.
2. Enter the amount and choose the asset. A send spends from one position. When the asset is both idle and on Aave, **Send from** picks which; **Private** shows what that position can send now, without the amount open orders hold.
3. Under **To**, paste or type the recipient's SEAL address, scan its QR codes with the camera button beside the field, or choose a contact. **Your accounts** lists your other accounts on this device. The codes are decoded on this device; no image leaves it. The address is checked as soon as you paste or scan it, and shows as the contact's name or a short `SEAL 1a2b…3c4d` form with its identicon. Choose **Change** to pick someone else. A contact saved with an address from an earlier version, starting `0x`, shows as **Old SEAL address**: ask them for their SEAL address and replace it before you pay them.
4. Under **How it arrives**, keep **Reclaimable** or choose **Direct** (below). The first time you pay an address, keep **Reclaimable**.
5. Choose **Review transfer**. The review opens beside the card. Check the recipient, how it arrives, what they receive, the fees and the total, and the submission method.
6. Confirm. The proof is generated on this device; the panel shows its progress and then the intent service's stages, or your wallet's confirmation.

Without an open account, the button reads **Open account to send**.

### Reclaimable or direct

|                       | Reclaimable                                                                                                     | Direct                                                               |
| --------------------- | --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| For the recipient     | Arrives by itself; they claim it into their balance with a private proof, made on their device in a few seconds | Arrives by itself, already in their balance; no proof, nothing to do |
| Fees you pay          | The relay fee, and their claim fee                                                                              | The relay fee                                                        |
| If they never take it | The payment stays pending until you reclaim it                                                                  | It stays theirs                                                      |
| Can you take it back? | Yes, after the [waiting period](#pending-payments-and-reclaiming)                                               | No. It is final                                                      |
| What you can see      | The moment they first spend it, and the transaction that spends it                                              | Nothing after it confirms                                            |

**Reclaimable** is the default. If a payment remains unclaimed, you can take it back once the waiting period ends. **Direct** is final on arrival, so check the address carefully. Both options work with every SEAL address.

A reclaimable payment's sender keeps its opening, so they can compute its nullifier and find the transaction that spends it. Had the recipient spent it straight in a withdrawal, a swap or a private quote, the sender would see that action: its destination, amounts or terms. SEAL never does: it first claims a reclaimable payment into an ordinary note, on its own after a random wait of 2 to 20 minutes or when the recipient collects it, and only that claim is what the sender sees.

### Delivery

Both kinds are delivered automatically through the relayer. Once the payment is mined, the relayer keeps its encrypted envelope, and the recipient's app picks it up within about a minute while SEAL is open, or the next time they open it. The review and the completion panel say so. When the recipient's app reads another relayer, that relayer copies the envelope once the payment is final on the network, so it can take up to about half an hour. If a payment still hasn't shown up, the recipient can choose **Settings → Account and backup → Look for missing payments**.

The payment file is the fallback, for when the relayer network isn't working. The app downloads it when you send, and **File** on the payment's row in **Your transfers** shares it again. Send it to the recipient by any channel; they open it in **Transfers → Receive → Open a transfer**. If the payment remains unclaimed, you can request a reclaim once the waiting period ends.

### What they receive

The amount you enter is what they receive. The fees come out of your balance, on top of it:

- **Relay fee.** The intent service's fee for submitting the payment. With **Wallet**, your wallet pays the network gas in ETH instead.
- **Their claim fee**, for a reclaimable payment. Their app claims it with a private proof and the intent service submits the claim, for a fee taken from the payment. So the payment carries that fee too: the intent service's claim quote now, plus 20%. The claim is priced when it happens: any of the fee it doesn't use stays with them, and if it costs more, the rest comes out of the payment. When no claim quote is available, the review says so, and the claim takes its fee from the payment. A direct payment needs nothing from them, so it has no claim fee.

The review lists **They receive**, each fee and the **Total** that leaves your balance. A fee that is a large share of a small payment, over 1% for example, is shown, not refused: you decide. **Max** sends your whole balance less the fees, rounded down. Any other amount the fees don't fit is refused, with the most you can send.

### Send by link

Choose **As a link** instead of **To an address** when the person you're paying has no SEAL account yet, or you have no address for them. Choose how long the link works for (1, 3 or 7 days) and review. SEAL makes fresh one-time keys, sends a reclaimable payment to them and shows the link: `…/#claim=…`. Copy it and send it privately.

- **Anyone with the link can claim it.** Treat it like cash. A link holds at most 1,000 of a stablecoin, 0.5 WETH or wstETH, 0.02 WBTC or 0.5 XAUT; send more to an address.
- The code is in the part of the link after `#`, which browsers never send to a server.
- A link is always sent in its own transaction, never in a batch, so you get the link only once its payment is on chain.
- Until it is claimed you can **Cancel link** from **Your transfers**: the money comes back to your main balance. When the link's time is up, the app stops claiming it; the payment stays claimable onchain until you cancel or reclaim it.

Opening a link shows **Claim a payment** with the amount. Without an account, choose **Create an account to claim**; the link waits in that browser tab while you set up. Then **Claim to my balance** spends the payment with the link's keys straight into your balance. The intent service pays the gas and takes its fee from the payment; without it, connect a wallet. If someone claimed it first, or the sender cancelled it, the panel says so.

### Send to several in one batch

Where the deployment settles batches, **Send to several in one batch** under the card pays up to 16 SEAL addresses at once, each a direct payment with its relay fee on top. Each payment waits in the relayer's batch as its own slot, so it needs one or two notes of its own: a slot can't spend another's change before that one settles. The review says how many fit your free notes, for example "3 of 4 fit", and sends those; send the rest after they settle, when their change is free again. Pick how long they may wait and their tier under **Cheaper if you can wait**, as for one batched payment; a group of 4 or more starts on **Group** (a batch of 4) while fewer than 4 others wait. Notes that no committed root holds yet keep the group to an hour.

Each payment is proved on your device and queued one after another, and each row shows how far it got. One that fails doesn't stop the others: **Try again** queues it again, or **Send now** sends it in its own transaction for the normal fee. Queued payments wait in Activity until their batch settles, and nothing is charged for one that doesn't.

## Receive and use funds

Payments arrive by themselves through the relayer. While SEAL is open, a payment shows within about a minute of being mined: reclaimable payments in **Your transfers** as **Available**, direct payments already in your balance. A payment sent while SEAL was closed shows the next time you open it.

If a sender gave you a link or a file, open **Transfers → Receive → Open a transfer** and paste the link, or drop, choose or paste the file. Reclaimable and direct payments both work, as do claim links (`…/#claim=…`), which open **Claim a payment**. Pasting a link does what opening it does, whichever site the link names.

Received reclaimable payments are claimed into your balance on their own while SEAL is open. Each one gets its own random wait, drawn from 2 to 20 minutes, and is claimed by itself, through the relayer, one payment per transaction: no claim joins two senders' payments. **Your transfers** shows **Collecting in about N min** until then. The wait is kept in your account on this device, so a reload doesn't restart it; if SEAL was closed when it ran out, the payment is claimed 1 to 5 minutes after SEAL opens again, never the moment it opens. A claim waits while another action runs or is under review, and while the relayer is down.

A claim is a private proof made on your device, and the relayer's fee for it comes out of the payment, which carries it. A payment worth less than 25 times that fee (the claim quote when the payment is found, checked again before the claim) is not claimed on its own: **Your transfers** shows **Collect manually — small payment**. So is one whose proof doesn't fit your device's memory.

Collect one at once with **Collect now** on its row, whatever its wait, or all of them with **Collect your payments** in **Transfers**. The review shows the claim fee first. A claim of a payment from the last few minutes commits the pool's newest root in its own transaction, so it goes through at once; its fee covers that. **Cancel proof generation** stops a claim, or any action, while its proof runs: nothing is sent. To claim only by hand, turn off **Settings → Your experience → Collect received payments automatically**. Either way, until it is claimed a received reclaimable payment never funds a withdrawal, a swap, a private quote or a payment: the sender, who can see when the payment is spent, would see that action too. If the sender takes it back first, it leaves your transfers.

## Your notes

A balance is held as notes, like bills in a wallet. Each position (an asset, idle or earning on Aave) has its own notes, and having many is fine. A send, swap or withdrawal uses up to two notes of one position at once, so with more than two, the most one action can use is what its two largest notes hold.

When a balance has more than two notes, **Transfers** shows **Your notes**: each balance with its notes, its value and a verdict.

- **No need to combine.** One action can use all of it.
- **Combine to use all of it in one action**, with what one action can use now. **Combine 6 → 1** merges that balance's notes into one.

Combine when you want to send or withdraw all of a balance at once, or to tidy up small notes. A limit order holds whole notes until it fills, expires or is cancelled, so a note the size of an order you plan is worth keeping. When every balance fits in one action, the card doesn't show.

The review says what will happen, for example "Combines 6 USDT · Idle notes into 1, in 1 step", and the fee. Each step is a private proof, made on your device, that merges up to eight notes. The intent service submits it and pays the gas, and its fee comes from the balance you combine. That is also why one combine merges one balance: a step gives back a single note, so it can't pay its fee from another balance. The review shows the fee however large a share of the balance it is. A note held by an open order stays as it is, and the review says so. When it's done, the result shows the balance's notes, such as "USDT · Idle: 1 note". Combining needs the intent service.

Other actions wait while a combine runs. If one stops partway, for example because the page closed, the card says so: "Combining USDT · Idle stopped partway: 1 of 2 steps done." **Finish combining** hands the remaining steps to the intent service again. A combine has a time limit of at most ten minutes. After it, the steps already done stay done, and the account can spend again.

## Your transfers

**Your transfers**, under the card, lists what you sent and received, newest first, with the amount and, when known, the recipient's name:

- **Reclaimable** payments: **Awaiting confirmation**, **Awaiting recipient**, **Claimed**, **Ready to reclaim**, **Reclaimed** or **Spent**. **File** downloads the payment file again while it is unclaimed.
- **Direct** payments: **Sent · final**.
- **Payment links**: **Link not claimed yet** (with **Copy link** and **Cancel link**), **Link expired**, **Claimed** or **Link cancelled**.

A transfer file is a payment receipt, not an account backup. Its filename can expose the date, asset and amount to anyone seeing the file. Keep your [recovery file](RECOVERY.md) separately.

## Pending payments and reclaiming

A **root** identifies a snapshot of the notes in the pool. The seven-day wait starts when the pool first records a root containing your payment. That can happen after the payment confirms. Until the wait ends, only the recipient can claim a payment sent to their SEAL address.

If the payment is still unclaimed, its row then shows **Ready to reclaim**. Choose **Reclaim** to return it to your balance, including the claim fee it carries. The intent service takes its fee from the amount. If you submit the reclaim yourself, your wallet pays gas.

After the wait, the recipient can still claim the payment. Whichever action confirms first wins. Contact the recipient before reclaiming. Direct payments are final.

A reclaimable payment to your own SEAL address is both sent and received: its row in **Your transfers** has **Collect now** at once, and **Reclaim** once the wait ends. Either returns it to your balance.

### Making sure a payment arrives

The waiting period sets the earliest time you can reclaim. The pool never returns the money automatically. You can leave a payment open as long as the recipient needs.

A **Direct** payment can't come back. Its recipient gets it from its encrypted message, which relayers keep once the payment is on chain, or from the payment file you send them. Once their app has picked it up, it is in their account file and encrypted backup. The recovery words alone can't rebuild it, because each direct payment is hidden with fresh randomness so that equal payments to one address can't be linked. If no relayer still holds the message and the recipient has no backup, account file or payment file, the payment is lost. Keep the payment file until the recipient confirms they have the money.

A confirmed payment cannot simply be reversed. When a response is lost, check its saved status before creating another payment. See [Backup & Recovery](RECOVERY.md#interrupted-or-missing-payments).

## Completion and privacy

Proof generation, delivery and onchain confirmation are separate steps. A completed proof does not mean money moved. The completion panel says what happened and what the recipient will see.

SEAL hides the balance, the payment's asset and amount, and who paid whom, but transaction timing, submitting addresses and grouping metadata remain observable. See [Privacy](PRIVACY.md) and [Fees & Costs](FEES.md).
