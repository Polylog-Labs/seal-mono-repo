# Sepolia payment links

Use this separate test app to invite up to 50 people to try a SEAL payment.
The private operator page funds the links. The tester page hands one out
after a short browser puzzle. Neither page is part of the wallet or relayer.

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
node --experimental-strip-types --test apps/testnet-links/tests/inventory.test.ts
node --experimental-strip-types apps/testnet-links/tests/campaign.ts
just build-contracts
node --experimental-strip-types apps/testnet-links/tests/fork.ts
```
