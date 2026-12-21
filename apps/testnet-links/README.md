# Sepolia payment links

## Public dispenser

The Sepolia web app serves [Test payments](https://app.sealpool.app/testnet).
Its [optional relayer service](../../intent-service-rs/SETUP.md#optional-sepolia-payment-dispenser)
starts empty. Anyone can contribute a funded link or receive one while supplies last.
Test tokens have no real value.

- Under **Donate**, choose **Open Transfers**. This opens a separate tab
  with **As a link** selected. Send Sepolia USDC or USDT from Idle or Aave,
  then paste the new link into the dispenser. Review the amount and
  consent to public distribution. The page checks that the dispenser serves
  this Sepolia pool before sending the payment code. If it reports that test
  payments are offline, keep the same link and retry once service resumes.
  Never paste a wallet backup or a private key.
  Once the payment is mined, the relayer can verify it directly against
  Sepolia while its finalized history catches up. If the transfer is still
  missing, the page retries every 12 seconds for up to 30 minutes while the
  tab stays open. Choose **Stop**, uncheck consent, edit the link or leave
  Donate to cancel retries. An ambiguous network error requires a manual retry
  with the same link.
- **Receive** checks for new public links every 15 seconds while visible
  and empty. It runs a short puzzle locally when you choose **Get a payment link**.
  The tab keeps a random receipt in session storage. If the response gets lost,
  refresh the same tab to recover the assignment. **Forget link** removes the
  receipt and does not put the link back in circulation.
- Choose **Open in SEAL** to review and claim the payment in the wallet.
  Act promptly. The donor, relayer and anyone with a copy can use the link.
  The relayer checks that the transfer is on Sepolia and unspent. It checks
  the funding block again before issuing or recovering a recent link. A chain
  reorganization can invalidate a recent payment. The relayer requires more
  than 15 minutes to remain when assigning it. Availability ends at the earlier of
  the link expiry and the seven-day refund window.

### Links for the iPhone app

The iPhone app offers **Get test tokens** on an empty Overview and in Settings.
It uses the same puzzle and relayer, and takes links kept for the app before
public ones. The public page never counts or gives out a kept link.
In Sepolia Settings choose **USDC** or **USDT** to request a payment in that
asset. **Either** and the compact Overview offer take the first eligible link.
Both idle and Aave payments qualify. If a link was already assigned, the app
recovers it first and shows its actual asset before you claim it.

To keep a link for the app, tick **Keep this link for the iPhone app** under
**Donate**. To give many at once, put one link per line in a private file, or
use a campaign's `inventory.sqlite`:

```sh
node --experimental-strip-types apps/testnet-links/server/donate.ts LINKS_FILE --iphone
```

The command waits for the transfer to appear and is safe to repeat. Don't also
serve the same inventory to testers. The app identifies itself with a request
field, not a credential, so a modified client could still ask for a kept link.
A donated link can't move between the two lists. Links last at most
seven days, so fund them when testers are ready.

To exercise the public flow locally, install the workspace dependencies, Playwright
Chromium and PostgreSQL. Set `SEAL_TEST_PG_BIN` to the PostgreSQL binary directory.
The browser test starts a temporary database and uses simulated Sepolia events.

```sh
just build-testnet
just test-intent-service dispenser -- --include-ignored
```

## Private campaigns

The separate local operator and tester pages below support campaigns for up to
50 people. Their SQLite inventory stays separate from the public dispenser.
The wallet and relayer never serve the operator page.

## Prepare a campaign

Run these commands from the repository root with the Node version in
`config/node-version`. Use the checkout with the **same Sepolia pool as
the wallet**. After a redeployment, update the deployment record and wallet
before funding a new campaign. Links from different pools are incompatible.

```sh
just install
just build-sdk
just check-stark-prover
node --experimental-strip-types apps/testnet-links/build.ts
node --experimental-strip-types apps/testnet-links/server/operator.ts
```

1. Open <http://127.0.0.1:4179> on the operator machine. The service uses
   `config/sepolia/testnet-config.json`. Set `SEPOLIA_RPC` to use another
   Sepolia RPC. Keep the operator service private.
2. Choose **USDC or USDT** and start with one link. Review the token address,
   balance, gas budget and expiry. Fund the displayed operator address with
   the selected test token and enough Sepolia ETH for its transactions. The
   default 50 × 10 requires 500 test USDC. All links in a campaign use one
   idle position. ETH is never a link asset. Confirmation approves the pool,
   deposits the total and proves a transfer per link. This can take time.
   The operator pays its own setup gas. Testers can use the wallet's relayer
   to pay claim gas in ETH and charge a token fee. Choose an amount above
   the current claim fee. The campaign does not run or fund a relayer.
3. Wait for **All transfers confirmed**. If interrupted, restart with the
   same `.local/testnet-links/` directory, review the remaining amount and
   resume. Keep this private directory and its account file for recovery.
   Never give the account file or funding wallet to the tester service.
4. Transfer only `.local/testnet-links/inventory.sqlite` to the tester
   service, under a separate operating-system account. This file contains
   spendable links. Give that account a private writable directory for it.
   Use one live copy. Restoring an old snapshot can reissue a link.

## Serve the tester

Run the build above on the serving host. No operator process is needed.

```sh
node --experimental-strip-types apps/testnet-links/server/tester.ts /private/inventory.sqlite
```

Open <http://127.0.0.1:4180> locally. For public testing set `ORIGIN` to
the exact HTTPS origin without a trailing slash. Proxy that origin to the
loopback listener, preserving the Host header. Disable caching and access
logs on the proxy. Serve only the tester listener. Keep the inventory
outside the web root. The service needs its SQLite database even when
the assets are served from a mirror.

The puzzle starts on request in a web worker. The default `WORK_BITS=15`
targets about five seconds in the reference browser. Device speeds vary.
One solution releases a link. A person can solve multiple puzzles. Reloading
the same tab recovers an issued link using the session token until expiry.
Forgetting it or closing the tab can lose access. Expiry ends distribution.
It does not automatically return funds to the issuer. The claim opens the
existing SEAL wallet. Ask testers for feedback without requesting links,
addresses or recovery words.

## Local checks

After building the app, run the following commands from the repository root.
The campaign test uses 50 synthetic links. The fork test needs Forge,
Anvil, a Sepolia archive RPC and Playwright Chromium. It deploys locally,
funds a payment for each token on the fork and checks a separate wallet's claim.
Neither test submits a public transaction.

```sh
node_modules/.bin/tsc -p apps/testnet-links/tsconfig.json
node --experimental-strip-types --test apps/testnet-links/tests/*.test.ts
node --experimental-strip-types apps/testnet-links/tests/campaign.ts
just build-contracts
node --experimental-strip-types apps/testnet-links/tests/fork.ts
```
