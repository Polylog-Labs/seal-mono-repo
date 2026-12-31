# Run a Maker

A maker quotes its own inventory through SEAL's private quote venue: private quotes to people who swap. Each trade settles as two private payments in one transaction: the maker pays the taker what it quoted, and the taker pays the maker what she sells. The chain shows that a trade settled, but not the assets, the amounts, the side or either party.

A maker runs inside a relayer: the relayer answers takers on its `/relay/rfq/*` routes and settles each trade through its executor. It proves through `seal`, the command-line wallet. The routes are described in [the intent service's README](../../intent-service-rs/README.md#private-rfq); what a taker sees is in [Swap](SWAP.md#private-quotes).

## What a maker does

1. It lists its pairs and sizes on `GET /relay/rfq/makers`.
2. A taker asks for a quote: the position she sells, the position she buys, how many shares she sells, and the precommitment of the note she receives. The maker prices it and answers with a firm quote, which names both notes and the trade hash. A quote holds none of the maker's notes: the first taker to accept takes them.
3. The taker proves her leg, paying the maker's note and bound to the trade hash, and accepts the quote before it expires.
4. The maker checks the taker’s leg and takes a last look at the price. `seal rfq leg --receive` proves the maker’s leg and saves both the expected incoming note and the input reservation in the encrypted wallet. The maker checks both commitments against the quote before its executor submits `RfqAdapter.settle`.
5. Both legs settle in one transaction or neither settles. Each wallet can find its incoming payment on the next sync, even if the relayer restarts and loses the trade status. An unmined note adds nothing to inventory.

The maker sends its leg to no one before the pair settles, so a taker never holds both legs as a free option on the quote.

## What you need

Run the relayer and `seal` from the same revision. Let existing trades and receipt imports finish before upgrading. A CLI without `rfq leg --receive` blocks new live fills. A previous fill with a missing receipt still needs `seal rfq receive` using the original position, shares and precommitment.

- **A relayer** you run, with its executor and the deployment's `RfqAdapter` (`make run` binds the run's `sealPool.rfqAdapter`).
- **Inventory in SEAL.** The maker pays from the private account of its `seal` wallet. Fund it with the positions you will pay out.
- **The `seal` CLI**, built from the repository and configured for the deployment.

```sh
cargo build --release --locked --manifest-path seal-cli/Cargo.toml
seal-cli/target/release/seal --config deployment.json --db wallet.json --key-file account.key account new
seal-cli/target/release/seal --config deployment.json --db wallet.json --key-file account.key deposit <position> <assets>
seal-cli/target/release/seal --config deployment.json --db wallet.json --key-file account.key deposit <position> <assets> --min-shares <shares> --execute
```

`deployment.json` is `{"chainId": …, "sealPool": {"pool": "0x…", "fromBlock": …, "rfqAdapter": "0x…"}}`. The account is 24 recovery words, like any SEAL account: `seal account new` prints them once; write them down. A deposit is public, like every [deposit](DEPOSIT.md); to keep the source of your inventory private, pay the account from another SEAL account instead. Deposit inventory as several notes: a trade in flight holds whole notes until it settles or fails.

Keep the wallet file and its signing key backed up. The words alone cannot recover a maker payment. [Check recovery from an encrypted export](../../seal-cli/README.md#recover-a-maker-payment) before using the account for live fills.

## Check balances and RFQ fills

Open the [relayer dashboard](https://app.sealpool.app/relayer) on a trusted device. Check the network and pool before importing. The relayer's public status and the private maker account are independent. Selecting a relayer does not grant access to its maker.

1. On the maker host, use the same deployment, database and key file as the running maker. Choose a fresh output path.

   ```sh
   seal --config deployment.json --db wallet.json --key-file account.key account export maker-account.json
   ```

2. Select **Import maker account** and open the encrypted `maker-account.json` with the maker's recovery file or its 24 words. Keep the database and signing key on the host. Anyone with the words can spend funds. Only enter them in a trusted build of the app.
3. Check the block number and export time. Balances include unspent notes, with reserved amounts called out separately. Aave positions show shares and, when the pool totals are available, their estimated token value at that block. **RFQ fills** shows the maker's payment after change and the payment received, matched to the settlement on the configured RFQ adapter.

The dashboard reads the export locally. It never imports into the wallet or sends the file, words or private amounts to the relayer. It reads public pool history and position totals from the configured RPC. Opening a transaction link tells the explorer which public transaction you selected.

After trading, refresh the pool history and import a new export. Use **Clear private data** to close the private view. Reloading, leaving the page or reaching the wallet's inactivity timeout also clears it. Protect the exports on disk separately.

Relayer fees have a [separate export](../operations/SIMPLE_RELAYER.md#fee-history). The maker's trading spread is outside the relayer fee total.

## Ethereum USDC and USDT

Use [the stablecoin maker profile](../../config/maker.usdc-usdt.ethereum.json) for both directions between the Ethereum launch pool's USDC and USDT Aave positions. It pays from private inventory. It needs no DEX account or API key. The [public filler](../operations/SIMPLE_RELAYER.md#solver) is a separate role and can run on the same relayer.

1. Rehearse with a recent Ethereum archive endpoint in `SEAL_FORK_RPC_URL`. From the repository root run `just full-e2e-test --stable-maker`. This creates disposable wallets on a local fork, deposits both Aave positions and exercises both private directions and public fills. Use a recent block so the price feeds pass the same freshness checks as on Ethereum.
2. For Ethereum, use the reviewed chain-1 deployment and matching runtime pins. Copy `config/maker.usdc-usdt.ethereum.json` outside the checkout. Set its absolute paths for the CLI, deployment, wallet and key. Restrict access to the operator. Set `SEAL_MAKER_CONFIG` to the copy in the relayer's private environment. Leave `paper` true and run `make run`. Check `/relay/rfq/makers` for both pairs and `http://127.0.0.1:9137/maker/status` for inventory and refusal counts. A paper quote cannot settle.
3. Set the exposure limits to your own capital. Amounts are **shares**. Initially one whole six-decimal stablecoin corresponds to about 10¹² Aave shares. Check current conversions with `previewDeposit` and `previewRedeem`. The example quotes about 1,000 to 25,000 tokens against a paper balance of 100,000 per asset. It limits each position to about 150,000, payouts to 100,000 per UTC day and 50,000 per hour. The live profile saves daily and rolling counters before submission. Run one maker per wallet.
4. For live trading, verify the executor can submit a two-proof settlement in one transaction and has sufficient ETH and budget. Fund both positions in multiple notes using the CLI above. A quote can use at most two notes and all open quotes together can hold half the inventory. Set `paper` to false only in your private copy, restart and verify the actual balances. Start with small exposure. For a planned stop, let outstanding trades finish, remove the profile from the environment and restart the Ethereum relayer.

With `rails.persistLimits` enabled, keep `wallet.json.rfq-limits` and its `.lock` file beside the private wallet and include both in protected backups. The ledger keeps daily totals and per-minute payout totals by position for limit enforcement. Each minute stays charged through its last second, so capacity can return up to 59 seconds later. The ledger contains no client or trade identifiers. Submitted trades consume capacity even if settlement fails or the result is unknown. A second writer, invalid ledger, missing ledger with an existing lock file or deployment mismatch prevents startup. A failed write pauses the maker before submission. Reconcile any pending trades against receipts before restarting. Restore matching state if needed. Paper mode keeps counters in memory.

The profile subtracts five basis points from a live Uniswap V3 quote and charges settlement gas separately. For a reference payout of 10,000 USDT the spread is 5 USDT. At acceptance and again after proving, the latest reference less the payout and freshly estimated network cost must leave at least two basis points. The two-basis-point last look also applies. The profile refuses an oracle deviation from one USD above 50 basis points for either asset, a pool mid outside 35 basis points of the oracle ratio, stale feeds, gas above 30 gwei or a quoted network charge above 30 basis points.

This is a target margin. Gas can change before inclusion. Failed transactions, rebalancing, Aave share movements and inventory losses can consume the spread. Use aggregate receipt costs and inventory changes to track margins. Replenishment is manual.

## Set it up

Write the maker's configuration, JSON (a `.json` file) or TOML, and name it with `SEAL_MAKER_CONFIG` in the relayer's `.env`, then start the relayer with `make run`. A maker that cannot start leaves the relayer running, and the RFQ routes answer `503 rfq_unavailable`.

```json
{
  "paper": true,
  "id": "desk",
  "deployment": "/srv/maker/deployment.json",
  "db": "/srv/maker/wallet.json",
  "keyFile": "/srv/maker/account.key",
  "spreadBps": 30,
  "minShares": "1000000",
  "maxShares": "2000000000",
  "pairs": [{ "sellPosition": "0x…", "buyPosition": "0x…" }],
  "prices": { "source": "fixed", "fixed": [{ "sellPosition": "0x…", "buyPosition": "0x…", "numerator": "1", "denominator": "1" }] }
}
```

The maker starts **on paper** (`paper`, true by default): it quotes and counts hypothetical fills from `paperInventory`, and never proves or settles; an acceptance answers `refused` with reason `paper_mode`. Set `"paper": false` to trade.

| Key | Default | Meaning |
| --- | --- | --- |
| `id` | `desk` | The name its listing and quotes carry. |
| `rpcUrl` | `SEAL_RPC_URL`, else the relayer's | The endpoint for prices and for `seal`. |
| `cli` | `seal-cli/target/release/seal` | The `seal` binary. |
| `deployment`, `db`, `keyFile` | required when live | The `seal` wallet. |
| `status` | none | A loopback address serving `GET /maker/status`. |
| `pairs` | required | From the taker's side: she sells `sellPosition` and receives `buyPosition`, which the maker pays. |
| `minShares`, `maxShares` | required | Bounds of a request's sell shares. |
| `spreadBps` | 30 | Your margin under the reference price. |
| `quoteValiditySecs` | 20 | How long a quote can be accepted (1 to 300). |
| `deadlineSecs` | 90 | When its trade must settle, at least `quoteValiditySecs + settleMarginSecs` and at most 600. |
| `settleMarginSecs` | 45 | Time to prove and settle: an acceptance leaving less before the deadline is refused. |
| `minEdgeBps` | 0 | Minimum spread retained after fresh settlement costs at acceptance and again before submission. Set at or below `spreadBps`. |
| `lastLookBps` | 10 | How much worse for you the price may be at acceptance than at the quote. |
| `maxConcurrentLegs` | 2 | Trades proving or settling at once. |

A Sepolia relayer needs none of this for test USDC and test USDT: `make run` creates and runs [its own maker](../operations/SIMPLE_RELAYER.md#a-maker-on-sepolia) from the test tokens its executor holds.

The loopback `/maker/status` reports open quotes, fill and refusal counts, inventory, precommitments and any halt. It keeps no per-trade diagnostic history. Public `/relay/health` includes maker readiness and counts. The built-in Sepolia maker also reports its test inventory. A quote never waits for `seal`: the maker reads its wallet (`seal balance`) every 30 seconds and after each trade, and makes precommitments ahead, four for each position it receives.

## Pricing and limits

Requests are exact-in: the taker names how many shares she sells, and the maker answers with how many it pays.

- **Reference price.** `prices.source` is `uniswap` (the best QuoterV2 output at the requested size over `feeTiers` and optional `via` routes, falling back to the configured tier when the list is empty, checked against the Chainlink `feeds` within `toleranceBps`, answers no older than `maxAgeSecs`), `binance` (Binance spot; each feed names its `binance` symbol in USDT terms, `USDT` itself being 1) or `fixed` (a rate per pair). The pool's ETH is priced as `weth`.
- **Your price.** A quote pays the reference amount less `spreadBps`, and with `gas` less the settlement's gas in the paid position's shares.
- **The last look.** At acceptance the maker prices the trade again, with the same spread and updated gas, and refuses (`price_moved`) when the quote pays more than `lastLookBps` above that.
- **Expiry.** A quote is accepted by `validUntil` or not at all (`quote_expired`); the legs bind the trade's `deadline` as their expiry, and the adapter refuses a pair after it.
- **Inventory.** A quote is checked against what the trades in flight leave, and holds nothing: asking costs a taker nothing, so held notes would let anyone lock the maker with quotes it never accepts. An acceptance takes the smallest one or two of your notes that cover it, and its leg spends exactly those, under the same lock that checks the rails, so two trades never count the same note. A taker who accepts second gets `busy` (429), and may accept again before `validUntil` or ask for a new quote.
- **Rails**, under `rails`: `maxPosition` (the most shares of a position held after a fill), `dailyVolume` (the most paid out per UTC day), `maxOpenQuotes` (16 unaccepted quotes per client), and the kill switch: once what a position paid out within `killSwitchWindowSecs` (3600) reaches its `maxWindowNotional`, quoting and filling stop for `killSwitchPauseSecs` (600). `maxQuotedShareBps`, from earlier releases, is read and ignored.
- **Takers.** The relayer allows each client `rfq.openTradesPerClient` (1) trades in flight, and refuses a leg whose nullifiers a trade in flight already spends (`leg_in_use`). Quotes and acceptances carry the relayer's admission work.

## Gas

The relayer's executor pays the gas for both proofs through `RfqAdapter.settle`. One [USDC to WETH settlement](../operations/evidence/ethereum-rfq-builder-fork.json) on a local Ethereum fork at block 26,610,259 used 10,035,827 gas. When enabled, `gas` includes this cost in each quote. The Ethereum wallet checks the disclosed network fee against its own prices before offering the trade for review. Custom settings can exceed the wallet’s limit even when a maker has sufficient inventory.

| Key | Default | Why |
| --- | --- | --- |
| `enabled` | false | Off unless set. |
| `ethUsdFeed` or `ethBinance` | one required | Chainlink ETH/USD (`ethUsdDecimals`, 8) or a Binance symbol such as `ETHUSDT`. |
| `settleGas` | 11200000 | Two transfer budgets for one settlement. |
| `multiplierBps` | 11000 | A 10% markup on the live gas price. |
| `maxGasPriceWei` | 50000000000 | Above it quotes are refused (`gas_above_cap`); an unreadable gas price is priced at it. |
| `maxShareBps` | 100 | A quote whose gas is more than 1% of what it pays is refused. |

## What each side learns

| Who | Learns |
| --- | --- |
| The relayer hosting the maker | Each request (pair and size), the taker's leg (her nullifiers, root and new commitments), her network address and the trade's outcome |
| The taker | The maker's quote and, once settled, its leg |
| Everyone | That a trade settled, when, its nullifiers and new commitments, and the adapter it used |

A private settlement omits trade terms from the public event. Timing, network traffic and other public operations can still link activity. The maker needs temporary quote and trade state to settle the order and respond to status requests. Keep the service and its private state isolated.

## Risks

- **Inventory and price risk.** You hold what you quote, and prices move. Keep quotes short; the last look and the kill switch limit a stale price, but do not remove it.
- **A hedge can reveal a trade.** Hedging a large trade on a public market can reveal its size and side.
- **Deposits and withdrawals are public**, like any other.
- **Recovery.** Back up the encrypted maker wallet after trading. Keep the account key and recovery words safe separately. The words alone cannot reconstruct the random precommitments used by this maker. If a submission result is unknown, sync the same wallet and check the pool before quoting again. An empty trade history after a restart tells you nothing about inclusion.

See also [Risks & Security](RISKS_SECURITY.md).
