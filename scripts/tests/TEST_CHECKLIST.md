# Manual test checklist

Every user flow to try by hand on the Sepolia release, before mainnet. Tick each box, and note anything
odd beside it: wording, layout, slowness, an error, a number that looks wrong.

The money-moving flows (deposits, withdrawals, transfers, payment links, swaps, conversions, private
quotes) are also automated through the real UI against the real relayer on a mainnet fork by
`just full-e2e-test` (see [integration guide](../../docs/INTEGRATION.md)); this checklist still covers what a person
should see.

**Setup.** Desktop Chrome, Brave, Firefox or Safari, an iPhone and an Android phone, plus a
phone-width window for the responsive pass. A browser wallet (MetaMask or Rabby) on Sepolia holding a
little Sepolia ETH. A second browser profile, or a second browser, to play the other person in
payments. The app is at
`app.sealpool.app`, the landing at `sealpool.app`, the relayer at `intent.sealpool.app`.

## 1. Landing page

- [ ] The hero heading decrypts through its phrases; the page reads correctly in light and dark.
- [ ] "On privacy" shows nine equal quote cards, each decrypting once, in a new order on each reload.
- [ ] Every navigation link and "Go to app" lands on the right page; no 404 links.
- [ ] Trade calculator and action cards: a prefilled draft opens in the app with the same values.
- [ ] Phone width: one column, no sideways scroll, the menu opens and closes.

## 2. Sandbox (no wallet)

- [ ] `app.sealpool.app/sandbox` opens the demo with no wallet and no account.
- [ ] Demo balances, illustrative Aave yield, a demo swap and a demo send all work and say they are a demo.
- [ ] Connecting a wallet leaves the sandbox for the real Sepolia app.

## 3. Account: create, lock, recover

- [ ] Create an account: set a device password; one under eight characters or mismatched is refused
      with a clear message.
- [ ] Save the recovery file (the 24 words, a static page), then drop it back in to check it; a wrong
      file is refused. A deposit waits until it is checked.
- [ ] Lock, then unlock with the device password; a wrong password says so and unlocks nothing.
- [ ] Reload the page: the account asks for the device password and nothing private shows before.
- [ ] Restore from the 24 words in a fresh profile: balances, notes and history rebuild from the chain.
- [ ] Restore from the recovery file in a fresh profile.
- [ ] Encrypted backup settings: on by default, shows the last upload, can be turned off.
- [ ] Device password: Change device password and Test it work; the recovery words replace a forgotten one.
- [ ] Unlock: the balance shows at once from the saved notes with "Syncing balance…", never $0.00,
      and updates in place when the sync lands.
- [ ] Auto-lock: with 5 minutes set, keep scrolling or typing past 5 minutes; it stays unlocked. Leave
      it untouched; it locks.
- [ ] Clear account data: clearing asks to confirm and leaves no account behind.

### Several accounts

- [ ] Overview shows the open account's picture and name; the name opens "Accounts on this device".
- [ ] Create a new account from there: its own 24 words, device password and recovery file.
- [ ] Add an existing account with its recovery words.
- [ ] Switch accounts: it asks for the chosen account's password, the other locks in this tab; a switch
      waits while a proof or save is running.
- [ ] ⋮ → Rename: the new name shows everywhere at once and is in the downloaded account file.
- [ ] ⋮ → Download account file (open account) and ⋮ → Copy address.
- [ ] ⋮ → Remove from this device: asks to confirm, removes only that account; its words bring it back.
- [ ] Transfers → Send lists "Your accounts"; a payment to one arrives as an ordinary transfer.

### Tabs

- [ ] Open the account in a second tab: "Account open in another tab"; Open in this tab moves it, and
      the first tab says it is open elsewhere.
- [ ] While the first tab is saving or submitting, Open in this tab refuses with a reason.
- [ ] On a phone, background the first tab until the browser freezes it: Open in this tab still takes
      the account over.
- [ ] After this tab's unlock has timed out, Open in this tab asks for the password first.

## 4. Funding and test tokens

- [ ] Connect the browser wallet; the address and network show correctly; a wrong network is flagged.
- [ ] Get test tokens: test USDC and the other test tokens arrive in the wallet.

## 5. Deposit

- [ ] Deposit test USDC into idle: approve, then deposit; the private balance updates.
- [ ] Deposit test USDC into Aave (earning); the yield shows and grows over time.
- [ ] Deposit ETH: one transaction, credited as WETH in the pool; no separate wrap step.
- [ ] Earn yield toggle: convert idle ↔ Aave for the same token; the balance carries over less nothing.
- [ ] Deposit from an exchange: the account's deposit address shows for the token. Send to it from the
      wallet as a plain transfer, then sweep: the note arrives, minus at most the stated sweep fee.
- [ ] Send to the same token address again: a second note arrives, and the address is unchanged
      after a reload and on a second device restored from the recovery words.
- [ ] The same deposit address flow for ETH: after its sweep the screen shows the next address.
- [ ] Deposit progress survives a page reload mid-way.

## 6. Balances and history

- [ ] The asset list shows each position, mode (idle or earning), amount and value.
- [ ] Amounts show at most 6 decimals, dust as "< 0.000001"; receive and spendable amounts round down,
      fees round up.
- [ ] Projected balance and yield figures look sensible; nothing reads NaN, negative or blank.
- [ ] Activity history lists each action with its status; a pending action turns confirmed by itself.
- [ ] Select one of your own rows (in My activity and in Pool activity): a panel says what it was, with
      amounts, status and transaction links. Someone else's row stays "Private action" and opens
      nothing. Pool activity rows link to the explorer.
- [ ] Notifications appear for incoming payments and completed actions.

## 7. Send and receive

- [ ] Copy your SEAL payment address; the QR code scans to the same address.
- [ ] On a phone, Transfers → Send → the camera button beside To: scanning a SEAL address QR code fills
      the recipient.
- [ ] Send a private payment to the second profile's SEAL address; it arrives there within seconds while
      the app is open (through the relayer, no file needed) and is claimed.
- [ ] The review's "They receive" is exactly the amount typed; the relay fee and, for reclaimable, the
      claim fee are added on top of the total.
- [ ] A small payment whose relay fee is over 1% shows the fee and goes through if confirmed.
- [ ] Reclaimable send (the default, listed first): the sender sees it as awaiting the recipient or ready
      to reclaim; after the recipient claims, it shows as claimed on both sides.
- [ ] Direct payment: final on arrival; the recipient's balance updates without a claim.
- [ ] Payment link: create one, open it in the second profile, claim it; the link cannot be claimed twice.
- [ ] Reclaim an unclaimed payment link as the sender.
- [ ] Request a payment: create a request link; paying it from the second profile fills it.
- [ ] Encrypted payment file: export a payment, drop it into the recipient's app, it imports.
- [ ] Receive addresses: create a second receive address; a payment to it lands in the same account.
- [ ] Remove an address (bin icon → Remove): it moves under "Removed" with Restore. The main address and
      an address holding money can't be removed. A payment to a removed address still arrives, and the
      address returns to the list with a note.
- [ ] Your notes: with more than two notes in a balance, the card says whether combining helps;
      Combine merges up to 8 notes per step; Finish combining resumes a stopped combine.
- [ ] Contacts: save a contact, send to it by name.
- [ ] Sending more than the balance is refused before any proof starts.

## 8. Withdraw

- [ ] Withdraw test USDC to a public Ethereum address through a relayer; the relay fee is quoted first,
      and the address receives at least the minimum shown.
- [ ] From an Aave balance: the review says "Paid out by: Aave"; the recipient's tokens come from the
      aToken contract.
- [ ] From an idle balance: by default two proofs (move to Aave, then withdraw) shown as one progress,
      with both fees; choosing SEAL's idle vault (1 proof) pays from the idle vault.
- [ ] Shield → Withdrawal privacy: the counts start from your last deposit or arrival of that asset, the
      bars show their numbers and the badge agrees with them.
- [ ] Withdraw WETH as ETH: the address receives native ETH.
- [ ] Self-submit (pay gas yourself, no relayer) for one withdrawal.
- [ ] A bad address is refused; the review screen shows the exact recipient and amounts.

## 9. Swap: market and limit

- [ ] Market swap USDC → WETH: the quote, minimum received and fees show; the solver fills it and the
      balance updates. (The test USDC/WETH pool is thin, so prices move a lot.)
- [ ] The swap panel follows it: Proof generated, Published to solvers, Auction (a falling amount and
      countdown), Filled by a solver, Private balance updated, with the fill's transaction link.
- [ ] A swap no solver fills: "Not filled. Your … is back in your balance." with the reason and Try
      again.
- [ ] The swap and limit reviews say the trade comes from SEAL, not from you.
- [ ] A DAI market swap fills (a first fill into a fresh Aave position needs over 3M gas).
- [ ] Holding a token both idle and on Aave: the ticket names the position ("Balance: … · Aave"), Sell
      from switches it, and an amount that doesn't fit says why.
- [ ] Swap the other way, WETH → USDC.
- [ ] Slippage setting changes the minimum received; quote refresh updates the price.
- [ ] Limit order: place one away from the price; it shows as open with its expiry. When the note holds
      more than the order, the review shows the split first, with its fee.
- [ ] Cancel an open limit order; its funds return to the balance.
- [ ] Let an order expire; it shows as expired and its funds are spendable.
- [ ] Order expiry field and intent timeout setting take effect.

## 10. Private quotes (RFQ)

- [ ] The makers list shows the test maker (USDC ↔ USDT), priced from Binance spot with a 2 bps spread.
- [ ] Quote 50 USDC → USDT: the best quote within max slippage opens its review at once; accept it;
      "Swapping with a maker" lists Proof generated, Sent to the maker, Maker signed its side,
      Confirmed on chain and Private balance updated; both balances update.
- [ ] Set a max slippage tighter than every quote: the tab says no quote is within it and offers Use
      Swap, Ask again and Change slippage.
- [ ] USDT → USDC the other way.
- [ ] Ask for more than every maker's listed size: "Insufficient maker liquidity" shows and nothing is
      proved.
- [ ] Let a quote expire before accepting: it is refused cleanly and can be asked again.
- [ ] The private-quote route explains its privacy, and the relay fee shows before accepting.

## 11. Relayers, gas and network

- [ ] The relayer list shows the SEAL relayer with its status; quotes show the relay fee.
- [ ] Add a custom relayer URL; a bad URL is refused.
- [ ] Gas page: "Relayers set their own fees. The SEAL relayer charges 10% above the actual cost to
      submit, as a margin for error."
- [ ] Custom RPC: set one, the app keeps working; a bad RPC is reported, not silently ignored.
- [ ] With the relayer unreachable, the app offers self-submission instead of failing.

## 12. Statements and verification

- [ ] More → AML → Generate report for a period: the PDF downloads at once, with progress, then a
      one-line result and what it contains (a summary, then a compact table) in the page.
- [ ] Download it: a PDF that prints cleanly, with "verify at https://app.sealpool.app/verify" on each page.
- [ ] More → AML: unlocked, the report form is in the page, the check on the right; locked, it asks to unlock;
      with no account, the check leads. Drop the PDF there, and on `/verify`: it verifies. A statement
      saved as JSON verifies too.
- [ ] Each transaction in the preview, on `/verify` and in the PDF links to the network's explorer.
- [ ] The statement's Sanctions check lists each deposit address as "Deposit address not on sanctions
      list" (or "on"), with the mainnet block; `/verify` shows it beside the answer now.
- [ ] A PDF whose attached statement was changed fails verification; editing only the printed text
      doesn't change the verdict, and `/verify` says the pages are only a rendering.

## 13. Settings and appearance

- [ ] Light and dark themes everywhere, including dialogs and docks.
- [ ] Payment sound setting toggles the sound.
- [ ] Protocol fees panel: every fee is 0%, with the 0.25% cap and 14-day notice stated.
- [ ] Prices: Portfolio values (On-chain only by default, or Fast (Binance)).
- [ ] No modals: actions open in the side dock.
- [ ] Top bar More menu: AML, Status, Gas and Docs, plus any tab that doesn't fit the window.

## 14. Phone width

- [ ] Every page above at phone width: nothing cut off, no sideways scroll, buttons reachable.
- [ ] Mobile navigation opens every page; More includes Settings, AML and Status.
- [ ] iPhone Safari: no zoom when a field gets focus; the 7-day storage notice shows in a tab, can be
      dismissed, and doesn't show when opened from the Home Screen.
- [ ] Add to Home Screen, open it, and restore with "Restore from recovery file" on the unlock screen.

## 15. Resilience

- [ ] Reject a wallet signature mid-flow: the app returns to the review step with a clear message.
- [ ] Reload during a proof: the action resumes or is safely abandoned; no funds are stuck.
- [ ] Two tabs on one account: only one holds it at a time (see Tabs above); neither corrupts the other.
- [ ] Stop the relayer mid-action (a claim or send): the pending action can be re-routed to another
      relayer and goes through at the reviewed fee.
- [ ] Go offline and back: the app reconnects and resyncs.

## 16. Walk-away (optional, CLI)

- [ ] `seal --words-file <recovery file> account import --words` in a fresh database finds every note
      the app made.
- [ ] `seal exit --to <address> --dry-run` lists every position from the words alone.
