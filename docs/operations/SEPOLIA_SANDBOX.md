# Sepolia operations

The [Sepolia configuration](../../config/sepolia/testnet-config.json) names the hash-based pool and its registered assets. The wallet and relayer read the same deployment. [Deployment receipts](../../config/sepolia/deployment-receipts.json) record the contracts, block numbers and transaction hashes.

Build the wallet with `just install` and `just build-testnet`. Serve it with `VITE_CONFIG_URL=/testnet-config.json npx --no-install vite preview apps/web --host 127.0.0.1 --port 4173`. The solver routes trades between USDC, USDT, DAI and WBTC through the funded mock market. ETH pairs use Sepolia's Uniswap V3 pools when liquidity is available. The solver uses the router's WETH to wrap native ETH.

ETH has only an idle position. WETH is not a registered asset. The four test tokens each have idle and Earn positions. For Earn, the pool lends to a [mock Aave V3 market](../../seal-pool/packages/contracts/test/mocks/SepoliaAaveV3.sol) deployed with the pool. The [deployment profile](../../seal-pool/packages/contracts/deployments/profiles/position-sepolia.json) sets the fixed annual rates listed in [Assets and positions](../protocol/DEPLOYMENTS.md#assets-and-positions). The market uses Aave's Sepolia oracle for prices. If a withdrawal exceeds the underlying tokens held in reserve, the market mints the difference from Aave's test faucet.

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

## Rehearse without a funded account

Run `just test-sepolia-fork` from a clean checkout with the pinned tools and
Python 3 on a Unix host. The upstream RPC supplies read-only data. The command
starts Anvil on loopback, checks the Sepolia chain ID and fork block hash, and
uses local test accounts. It defaults to the finalized block. Pass
`--block 12337506` to replay that height with an archive RPC. Override the
provider with `SEAL_SEPOLIA_RPC_URL` or `ETHEREUM_SEPOLIA_RPC`.

The rehearsal deploys the stack and repeats the command with the two journals.
The restart must preserve the deployer's nonce, wallet configuration, relayer
pins and receipts. Then the test rolls back only the local deployment blocks.
It recovers both journals and checks that every transaction hash returns in a
different block. On the recovered pool it deposits USDC and DAI in the mock
market, advances 30 days and withdraws both with interest.

Save the source commit, fork height and hash, prover manifest digest and test
results. Keep `.local/sepolia-fork` private. A new test replaces its run files.
Pass `--keep` to leave the fork running after success. Anvil uses Prague
rules here. Check the [Amsterdam gas limits](../../seal-pool/packages/contracts/deployments/profiles/sepolia-create-gas.json)
on the selected build and use fresh estimates for unpinned calls. Never copy
the fork's gas estimates or connection files into a live run.

## Deployment

Compare the existing release with the proposed build before scheduling a new
pool. A wallet or service update can use the same pool when the contracts and
configuration still match. Preserve the previous complete release and keep
withdrawals available for any older pool.

Use `just build-contracts`, then load the private deployment environment with
Node's `--env-file` and run `scripts/deploy/sepolia.ts` for a read-only
preflight. Use `--broadcast` only for an approved deployment. The script
deploys the mock market, its aTokens, the pool and the RFQ calldata contract.
The solver's mock exchange stays across releases. The script checks the
creation pins and saves each signed transaction before sending it.

Resume an interrupted deployment with the same build, deployer and private
output directory (default `.local/sepolia-release`). The deployment uses
the same Python 3 directory lock as Ethereum. The operating system releases
it when the process exits. Never run two versions against one directory.
If a previous version left `broadcast.lock`, stop and reconcile the old
process, journals, pending transactions and nonce before clearing the old
lock. Never remove a journal to retry a failed step. A new rehearsal needs
a fresh directory and cannot continue a live deployment.

Review `testnet-config.json`, `relayer-pins.json` and
`deployment-receipts.json` before placing them in `config/sepolia`. Keep
the signed journals private. Repeat the [release checks](MAINNET_RELEASE.md#candidate-manifest)
and wallet exercise with the installed service before cutover.
