# Privacy

SEAL hides private balances and the asset and amount of internal private transfers. It does not make every blockchain action invisible or guarantee anonymity. This page defines the user-facing privacy boundary; the [Security Model](../security/SECURITY.md) covers technical assumptions.

## Privacy by action

| Action           | Private                                                                         | Public or potentially observable                                                                                   |
| ---------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Deposit          | Spending keys and private record openings                                       | Submitting wallet, token, amount, timing, public commitments and record hashes                                     |
| Hold and earn    | Individual SEAL balances, ownership and private records                         | Aggregate backing, lending market activity, public token and reserve data                                          |
| Send and receive | Transferred asset, amount and private ownership information                     | Sender submitting address, timing, proof metadata, commitments, nullifiers and grouping; delivery-service metadata |
| Direct payment   | Asset, amount, recipient, and when the recipient spends it, even from the payer | Submitting address, timing, the new commitment and the payer's nullifiers; delivery-service metadata               |
| Receive address  | Which pool notes pay your address: holding it does not find them onchain        | That two payers paid the same person, if they compare the address; what you reveal yourself                        |
| Payment link     | The account that sent it, and who claimed it                                    | Anyone holding the link can claim it; the claim's timing and submitter                                             |
| Swap             | Private input ownership, the order owner and the returned SEAL record openings  | Sold and received positions, sold amount, auction terms, expiry, fill amount, solver route, timing                 |
| Private quote    | Assets, amounts, side and both parties, onchain                                 | The pair and size, to makers you ask; your spent notes, to the maker you trade with; timing and submitter          |
| Withdraw         | Remaining SEAL balance and input record openings                                | Destination, withdrawn assets and amounts, submitter, timing and grouped payouts                                   |

A proof exposes its route and output count. A fee note, a payment commitment or a public withdrawal can identify the kind of action. Actions submitted close together can also be linked by timing, including a note split immediately followed by an order.

## What a sender can see

A **reclaimable** payment's sender can see how you first spend it, not just when. The sender keeps the payment's opening so they can take it back after 7 days, so they can compute its nullifier and find the transaction that spends it. Spent straight in a withdrawal, that transaction shows the destination and amount; in a swap or a private quote, its terms. So SEAL never spends an unclaimed reclaimable payment in a withdrawal, swap, private quote or payment: it first claims it into an ordinary note, on its own after a random wait of 2 to 20 minutes while SEAL is open, one payment per claim, or when you collect it. A payment worth less than 25 times its claim fee waits for you to collect it ([Send and receive](SEND.md#receive-and-use-funds)). The sender then sees only that a claim happened and when; what you do with the claimed note afterwards spends a different nullifier, which they cannot compute. That is why **Direct** is the more private choice for someone you have paid before; **Reclaimable** is the default, because it comes back if it never reaches them.

A **direct** payment's payer cannot see when you spend it. The payer builds the note for your key with fresh randomness and sends you that randomness, but spending it needs your spending key, so the payer can never compute its nullifier. They cannot take it back either.

Each account has one payment address, so two payers who compare the address they paid can tell they paid the same person. Having your address does not let anyone find payments to you on chain: each payment, direct or reclaimable, uses fresh randomness, so two payments of the same amount to you look unrelated. Send a **payment link** to a payer who should not learn your address.

A **payment link** carries one-time keys that nothing ties to your account. Whoever opens the link can claim it, and so can anyone they share it with. The code sits after `#` in the link, which browsers do not send to servers, but it can still leak through chat history or screenshots.

## Deposits, withdrawals and timing

The public entry and exit can give observers clues about internal activity. Distinctive amounts, rare assets, short delays and a small number of plausible participants can make correlation easier.

An observer can compare timing and public metadata even without reading the private balance. More transactions do not automatically create more anonymity: repeated activity by the same party or activity known to a cooperating operator may add little uncertainty. SEAL does not report a guaranteed anonymity-set size.

## Intent services and service metadata

An intent service can submit an authorized action without receiving your spending keys. This can avoid using your wallet as the onchain submitter, but does not guarantee anonymity. Intent services, archives and RPC providers can observe request timing, IP addresses, sizes and other service-specific metadata.

Direct wallet submission publicly associates that wallet with the action. Encrypted storage protects contents, not traffic metadata or availability.

### Payment delivery

A private payment reaches its recipient through the relayer's memo store, with no mailbox per recipient. Each envelope is encrypted to the recipient and padded to one size, and nothing in it or in the store names the recipient. Your app asks for the envelope of every pool action since it last read them, from the relayer's feed or by the hash each event carries, and tries each one with your own keys, so what it asks the relayer for is the same whether a payment is yours or not. While SEAL is open it checks for new pool actions about once a minute.

So the relayer, or anyone watching it, learns that your device uses SEAL, its network address and when it is online. It does not learn which payments you receive, or that two payments went to the same person. Where your app starts reading shows about when it last read. When you restore from an account file, it shows the period the account was made in, about a week on Ethereum, shared with every account made in that period. A restore from the recovery words alone starts at the pool's first block. Other requests have their own timing: SEAL claims a reclaimable payment after a random 2 to 20 minutes (1 to 5 minutes after it opens, for a wait that ran out while it was closed), and asks the relayer for a claim quote when it first finds one, and backs up your account within three minutes of a new payment ([Backup](BACKUP.md)). Tor hides your network address as well. Details: [Transfer delivery](../protocol/TRANSFER_DELIVERY.md#reading-the-memo-store).

Receiver memos use hybrid encryption. Relayers keep the ciphertext, and other parties can keep copies of it. Revealing a viewing key can expose memos encrypted for that key. The client proof masks its witness, while public inputs and timing remain visible. See [post-quantum security](POST_QUANTUM.md).

## What your RPC sees

The app reads the chain through the deployment’s configured RPC endpoints or the node you choose in **Settings → RPC connection**. Each provider sees the requests it handles, their timing and the IP address you connect from.

- **Account sync** downloads every pool log by the pool's address alone, the same download for every user. It names none of your notes, nullifiers or keys.
- **Creation block.** When you make an account, the app asks for the latest block and for the last block at a multiple of 50,000, and keeps the second one in your account so that it reads your payments from there. Each time you load the page, it asks for that block again to check that the chain still holds it. The RPC learns that an account was made when the first request came, and later the period it was made in, about a week on Ethereum. Every account made in that period asks for the same block, but with your address and the timing it can help the RPC guess that two sessions are one account's. An account restored from its words alone, or made less than 50,000 blocks after the pool, may have no such block.
- **Pool history.** The app keeps the pool's public logs on the device and asks the RPC for newer blocks by the pool's address only. Between syncs it checks the pool-wide note count from the relayer, or from the selected RPC if the relayer has no recent count. This check sends no account identifier. A change triggers a sync even if someone else received the new notes. The app also syncs about once a minute when the count stays the same. A new device may start from a relayer’s copy of the public history. The relayer sees the device’s IP address and a request for the whole history.
- **Private balances.** The app reads public data at a single block, including each vault’s total assets, total share supply and the pool’s accounted shares in that vault. It uses those figures on your device to value the shares your account holds. The RPC sees which positions it was asked about. Your individual share counts and resulting balances stay on your device during valuation.
- **Trade quotes.** A swap estimate that calls an onchain quoter sends the token pair and the amount to price. The provider can see that amount before you submit a transaction, even if you abandon the trade. After submission, the app also looks up the transaction by its hash.
- **Your wallet.** With a wallet connected, the app reads its token balances every minute and when you return to the tab, and its approvals and permit nonces before a deposit. This ties the wallet's address to your IP address. Transactions your wallet sends also go through the wallet's own RPC.
- **Exchange deposits.** Opening the deposit-address panel asks the factory to quote each candidate’s position, note precommitment, recovery hash, fee caps and rescuer address. It also requests the code at the derived deposit address. The wallet checks that the factory derives the same address before displaying it for the first time; a later opening shows the address the browser remembered at once and checks it again. It does this for the first five addresses of the asset and five past the last one used. While open, the panel reads the shown address and any with funds again about every 15 seconds. The provider can associate even an unfunded address with your session and recognize it if a withdrawal from an exchange arrives later. Closing the panel stops this polling. A relayer configured to sweep deposits separately receives the terms for the displayed address so it can watch for funds. Deposits sent to the same address are tied to each other on chain, and each token has one address.
- **Private quotes.** While a trade settles, the app looks for its settlement by the trade's hash.

The RPC never receives your recovery words or spending keys. Request timing can still connect a wallet address, an exchange deposit address, a quoted trade size and a later transaction to one session. A node you run or trust limits who gets those observations. Tor Browser hides your IP address from the provider, which can still correlate the addresses and amounts within its requests.

## Swaps

A swap or limit order is published to the order hub with its proof. The hub, solvers and anyone reading the book see its terms: the positions, the sold amount, the auction and the expiry. They do not see its owner. The fill is public, and the solver's route usually runs through public markets such as Uniswap. Keeping the result in SEAL does not conceal the fill. The amounts, assets and timing may help correlate inputs, outputs and other activity, and withdrawing the exact amount a fill credited links the two.

A private quote from a maker hides more: the chain shows that a trade settled, but not the assets, the amounts or the parties. The makers you ask learn the pair and the size, and the maker you trade with also sees which notes you spend before the trade settles. The adapter has no protocol viewing key. See [Private quotes](SWAP.md#private-quotes).

Cancelling an order now with your wallet makes that wallet's address public as the canceller. Letting the order expire reveals nothing new. See [Swap](SWAP.md#cancel-an-order).

## Local proofs and trusted devices

Your browser generates your 24 recovery words, and every account key comes from them, not from a wallet signature. This browser's copy of the account is encrypted, and a device password unlocks it through Argon2id. Account files and relayer backups are encrypted with keys from the words, so nothing in them can be guessed offline. The recovery file holds the words themselves: anyone who has it controls the funds. The app never sends the words or the device password anywhere; relayers receive only the encrypted backup. Someone who copies this browser's storage can try to guess the device password offline; Argon2id makes each guess slow, and the app warns when a device password is easy to guess.

This protection applies while the account is locked. It does not protect plaintext from a compromised device, extension or app script after unlock.

Privacy proofs and their private inputs are computed locally in the browser. A proving server does not need the private witness. The genuine app build, your device, browser access and cryptographic assumptions still matter. Anyone with access to the unlocked private account can read its accessible records.

The account app does not load analytics. The sandbox does not contact real
relayers; service discovery runs only for the selected real deployment.
Its response headers block framing,
isolate it from sites that open it in a popup, and restrict resource embedding to
the same origin. These controls complement the browser's same-origin policy;
they do not protect against malicious extensions, a compromised app build or
scripts deliberately trusted by the app. The app loads no third-party sign-in or
identity scripts. Custom RPC settings allow network access to the selected
provider; the provider can observe those requests.

**My activity** comes from your account in the browser and sends no request.
**Pool activity** and the Pool page read only public pool data, through the
selected RPC. With an account open, pool activity reuses what the account sync
already read. The Status page reads the intent service's public health endpoint
every 15 seconds while it is open. These requests carry no account data, but
the RPC provider and the service can see their timing and your IP address.
Balance and wallet reads do; see [What your RPC sees](#what-your-rpc-sees).

Keep your [recovery file](RECOVERY.md) offline, confirm recipient addresses independently, and read [Risks & Security](RISKS_SECURITY.md). Privacy does not guarantee financial or physical safety.
