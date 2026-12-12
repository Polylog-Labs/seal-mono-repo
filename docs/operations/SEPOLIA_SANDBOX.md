# Sepolia operations

The [Sepolia configuration](../../config/sepolia/testnet-config.json) names the hash-based pool and its registered assets. The wallet and relayer read the same deployment. [Deployment receipts](../../config/sepolia/deployment-receipts.json) record the contracts, block numbers and transaction hashes.

Build the wallet with `just install` and `just build-testnet`. Serve it with `VITE_CONFIG_URL=/testnet-config.json npx --no-install vite preview apps/web --host 127.0.0.1 --port 4173`. Sepolia uses Aave V3's test tokens and Uniswap V3 routes. Aave's own Sepolia reserves are over their supply caps or pay no interest, so the pool lends to a mock Aave V3 market (`seal-pool/packages/contracts/test/mocks/SepoliaAaveV3.sol`), deployed with it. Each reserve accrues the fixed APR in the [deployment profile](../../seal-pool/packages/contracts/deployments/profiles/position-sepolia.json): 5% for USDC, USDT and DAI, 2% for ETH and 1% for WBTC. Nobody borrows, so the interest is minted: a withdrawal short of underlying mints the difference from Aave's public test faucet. Only tokens the faucet mints are listed: ETH is an idle position only and WETH is not listed, so the deployment puts no ETH or WETH anywhere and spends only gas. Sepolia ETH used in a test is withdrawn back to the deployer afterwards. Anyone can add to it by sending WETH to that aToken. Prices come from Aave's Sepolia oracle. The pool uses Aave's WETH, and the solver uses the router's WETH for native ETH swaps.

An existing Sepolia executor can use `make check-config` and `make run`. The service takes the pinned deployment from `config/sepolia` and keeps its executor identity. Set `SEAL_TESTNET_RUN` in the launcher to select a different complete run. For private RFQ, the built-in maker uses test USDC and USDT held by the executor. It deposits the inventory into the selected pool before accepting quotes. The relayer publishes oversized RFQ calldata in small onchain pages, then settles both proofs atomically through the RFQ adapter. See [relayer setup](SIMPLE_RELAYER.md#running-on-a-fresh-host).

## Batch settlement

Use a provider that supports `eth_estimateGas` with a block hash. Rehearse payouts to fresh token balances as well as existing ones. On Sepolia the [relayer](../../intent-service-rs/README.md#batch-route) allows up to 24,000,000 gas for the configured settlement contract's final `settle` call. It checks fee coverage for the padded limit before signing. If coverage is insufficient the batch can wait or expire after certification. Check the payout receipt and each slot's status before counting a settlement. Ethereum mainnet keeps the 16,777,216 limit.

Before enabling batches, export `ETH_RPC_URL` for the relayer's Sepolia provider.
From the repository root, check each provider separately with this read-only Bash
command. It estimates a getter on the configured contract with the same gas ceiling
and block selector as settlement.

```bash
(
set -euo pipefail
test "$(cast chain-id)" = 11155111
target=$(jq -er '.sealPool.batchSettlement' config/sepolia/testnet-config.json)
hash=$(cast block finalized --json | jq -er .hash)
call=$(cast calldata 'aggregateVerifier()')
request=$(jq -nc --arg to "$target" --arg data "$call" '{ $to, $data, gas:"0x16e3600" }')
gas=$(cast rpc eth_estimateGas "$request" "{\"blockHash\":\"$hash\"}" | jq -er .)
cast to-dec "$gas"
)
```

Expect a positive gas estimate. An invalid-params response with this selector
requires a compatible provider even if estimates by block number work.
This checks request support only. Rehearse the actual payout with the operator's
`gasHeadroomBps` setting. The default is 12,500, so a 19,770,340 estimate reaches
the 24,000,000 ceiling. At 12,000 the same estimate gives 23,724,408.

## Deployment

Use `just build-contracts`, then load the private deployment environment with Node's `--env-file` and run `scripts/deploy/sepolia.ts` for a read-only preflight. Add `--broadcast` to deploy. The script deploys the mock Aave market and its aTokens, then deploys the pool on that market. It pins the solver's mock exchange (`solver.mockMarket` and `mockMarketPools` in the profile), which stays across releases. `just test-sepolia-fork` rehearses the same script with `--rehearse` on an Anvil fork of Sepolia, then deposits USDC and ETH into Aave, lets 30 days pass and withdraws both with their interest. The script uses the build's pinned Amsterdam creation limits (`seal-pool/packages/contracts/deployments/profiles/sepolia-create-gas.json`) and records each signed transaction before broadcasting it. The current limits keep the previous release's Amsterdam figures for every contract whose deployed size did not grow, including the pool, whose code shrank by 762 bytes. `BatchSettlement`, the pool's root verifier over the 16-slot aggregate verifier, grew by 44 bytes; its limit is scaled from that release's Sepolia receipt at about 1,556 gas per deployed byte with the same 10.9% margin. The eight-slot root verifier is no longer deployed. Use the same output directory to resume an interrupted deployment. The journal stays in `.local/sepolia-release`. The public connection files and receipts go in `config/sepolia` after review.
