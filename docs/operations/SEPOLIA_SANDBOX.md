# Sepolia operations

The [Sepolia configuration](../../config/sepolia/testnet-config.json) names the hash-based pool and its registered assets. The wallet and relayer read the same deployment. [Deployment receipts](../../config/sepolia/deployment-receipts.json) record the contracts, block numbers and transaction hashes.

Build the wallet with `just install` and `just build-testnet`. Serve it with `VITE_CONFIG_URL=/testnet-config.json npx --no-install vite preview apps/web --host 127.0.0.1 --port 4173`. The solver uses a funded USDC hub for swaps among USDC, USDT, WBTC, wstETH and EURC. ETH and WETH pairs use Sepolia's Uniswap V3 pools when liquidity is available.

Sepolia mirrors the [Ethereum launch positions](../protocol/DEPLOYMENTS.md#assets-and-positions). The [mock Aave V3 market](../../seal-pool/packages/contracts/test/mocks/SepoliaAaveV3.sol) uses the fixed rates in the [profile](../../seal-pool/packages/contracts/deployments/profiles/position-sepolia.json). The wallet reads USDC, USDT and WBTC prices from Aave, uses Aave's WETH quote for both ETH forms and reads wstETH and EURC from the test oracle.

Run `just check-sepolia-markets` to check liquidity without sending transactions. It quotes the equivalent of 1,000 USDC in both directions on each mock pair, compares the result with the reserves and fee, and requires the spot price to move by less than half a basis point per pool. Supply a block number to repeat a measurement. The 0.05% swap fee per pool still applies.

## Switch an existing Sepolia relayer

For a foreground relayer on `main`, stop the existing process. After the address update merges, run these commands in the repository on the VPS.

```sh
git pull --ff-only
make run
```

Use the same private environment and database. The launcher rebuilds the binaries, selects `config/sepolia` by default and preserves the executor identity. A saved `SEAL_DEPLOYMENT_RUN` or an explicit launcher override (`SEAL_DEPLOYMENT_RUN` or `SEAL_TESTNET_RUN`) can pin another directory. If the service reports unresolved transactions from the old pool, reconcile them before switching. Never reset the service to bypass that check.

If a service manager runs the relayer, use its restart command and keep a single process for the executor. A unit that runs `make run` rebuilds on startup. A unit that starts a compiled binary directly needs the [build step](../../intent-service-rs/SETUP.md#2-check-out-and-build-the-approved-revision) before restart.

Verify that `/relay/health` reports the pulled commit, the configured pool, the original executor, active signing and `"testnetDispenser":true`. Check `/relay/testnet/status` for the same pool and a count of available links. Payment links belong to their original pool. A fresh pool starts with `remaining` of zero until someone donates new links. Before promoting the wallet, confirm that `/relay/info` agrees on chain and pool and that `depositAddresses.factory` matches `sealPool.depositAddressFactory` in the wallet configuration.

Replacing only the deposit factory leaves the pool and notes unchanged. The wallet can recover funds at addresses derived from `previousDepositAddressFactory`, and the relayer keeps watching existing registrations there. New deposit addresses use the replacement factory. If the pool itself changes, keep the previous wallet and proof files available for direct exits.

For private RFQ, the built-in maker uses test USDC and USDT held by the executor. It deposits the inventory into the selected pool before accepting quotes. The relayer publishes oversized RFQ calldata in small onchain pages, then settles both proofs atomically through the RFQ adapter. See [relayer setup](SIMPLE_RELAYER.md#running-on-a-fresh-host).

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

After settlement, run `just check-sepolia-batches "$from" "$to"` over a finalized
range containing the batch. Use at most 50,000 blocks, starting at or after
the [deployment block](../protocol/DEPLOYMENTS.md#sepolia). The command compares
receipts and pool events across both configured providers. An empty range of
settlements or a mismatch fails the check.

## Rehearse without a funded account

Run `just test-sepolia-fork` from a clean checkout with the pinned tools and
Python 3 on a Unix host. The upstream RPC supplies read-only data. The command
starts Anvil on loopback, checks the Sepolia chain ID and fork block hash, and
uses local test accounts. It defaults to the finalized block. Pass
`--block 12342663` to replay that height with an archive RPC. Override the
provider with `SEAL_SEPOLIA_RPC_URL` or `ETHEREUM_SEPOLIA_RPC`.

The rehearsal deploys the stack and repeats the command with the two journals.
The restart must preserve the deployer's nonce, wallet configuration, relayer
pins and receipts. Then the test rolls back only the local deployment blocks.
It recovers both journals and checks that every transaction hash returns in a
different block. It checks all six token balances after funding. On the recovered pool it
deposits ETH, USDC, USDT, wstETH and EURC, advances 30 days and withdraws
all five with interest using the pinned prover. It sweeps the USDC withdrawal
into an idle note, then withdraws idle ETH to the same deployed USDC address.
The wallet signs an ETH rescue and checks the payout, nonce and USDC note.

Save the source commit, fork height and hash, prover manifest digest and test
results. Keep `.local/sepolia-fork` private. A new test replaces its run files.
Pass `--keep` to leave the fork running after success. Anvil uses Prague
rules here. Check the [Amsterdam gas limits](../../seal-pool/packages/contracts/deployments/profiles/sepolia-create-gas.json)
on the selected build and use fresh estimates for unpinned calls. Never copy
the fork's gas estimates or connection files into a live run.

### Verify the default prover

The default prover uses 22 root queries with 24 bits of query grinding.
The [Sepolia configuration](../../config/sepolia/testnet-config.json) already
names the matching pool and verifier stack. The [20-query creation pins](../../seal-pool/packages/contracts/deployments/profiles/sepolia-create-gas-20-queries.json)
remain available to reproduce the previous deployment. Keep that pool's
wallet, prover and recovery files together for withdrawals.

Use Node from `config/node-version`, Anvil 1.5.1 and Geth's
[`evm` 1.17.11](https://github.com/ethereum/go-ethereum/releases/tag/v1.17.11)
on `PATH`. The following commands need a read-only archive RPC and no funded account.

```sh
just test-sepolia-fork
just test-sepolia-amsterdam
```

Record the printed fork height. In a fresh checkout of the same revision,
repeat with a second provider and `--block <height>` on the first command.
Compare the block hash, the 51 steps after restart and local recovery,
and the five interest-bearing withdrawals. The fork uses
`.local/sepolia-fork/run`. Stop Anvil before the second command so
its fork cache is available. Keep that cache and the signed test journals private.

The second command reads the origin header and six system contracts.
Geth executes one transaction per synthetic Amsterdam block, starting
from the cached accounts and storage, empty request queues and the fork
base fee. It checks the [18 creation pins](../../seal-pool/packages/contracts/deployments/profiles/sepolia-create-gas.json)
against the build and replays those creations at their exact signed limits.
For the other steps it measures gas at the deployment ceiling, then
repeats from the same state with 25% added using the local test account.
It checks all 28 runtime hashes against the recovered receipts. Retain
the output with the tested commit and tool versions. Live RPC estimates,
fee checks and the launch freeze still apply.

The deployment script and both checks use the same creation pins without
a profile flag. The wallet inherits the public RPC order from
`config/sepolia/testnet-config.json`. An operator RPC override stays private.
The journal binds the selected creation pins. Never copy a fork journal into
a live run.

Before cutover, archive the previous connection files, wallet, prover,
service revision and recovery state. Drain the previous executor and maker.
If acceptance fails, stop new submissions to the candidate, reconcile
its pending transactions, restore the previous service and connection
files together and verify withdrawals against the original pool. Preserve
the candidate journals and withdrawal access for any notes already created
there. Changing the wallet configuration cannot move notes between pools.

## Deploy with Make

Use a full clone of `main` on a private machine. From the repository root, check
the [laptop setup](../../scripts/deploy/README.md#deploy-from-a-new-laptop)
and then the build and live network. Neither command needs a key. The preflight
reports the deployer's balance and the maximum spend in Sepolia ETH.

```sh
make check-deploy
make preflight-sepolia
```

For a live testnet deployment, put the Sepolia deployer's hex private key in
the ignored root `.env`. Use a separate checkout from the relayer and mainnet.
Restrict the file to your account with `chmod 600 .env`.

```dotenv
DEPLOYER_KEY=
```

The key must belong to `0x04E7aD617B38D9FCd9A65C8A1b30255350faC8C6`.
The `0x` prefix is optional. To use your own HTTPS endpoint, set
`SEAL_SEPOLIA_RPC_URL` in the same file. Both targets check the launch
freeze and prover, install missing dependencies and build the contracts.

**This command spends Sepolia ETH immediately after its checks.** The
Sepolia driver calculates its own spending cap and registers all twelve
test positions. It leaves the hosted wallet and relayer unchanged.

```sh
make deploy-sepolia
```

The terminal shows the transaction count, hashes, deployment addresses and
cumulative Sepolia ETH spent. The total includes fees and the ETH wrapped into
WETH, shown separately. A restart rechecks earlier receipts and includes them
once in the total. The final summary lists all contract addresses.

To resume, rerun the same command with the same build, key and private
directory. The default is `.local/sepolia-release`. For an existing run
elsewhere, export `SEPOLIA_RUN` with its original directory before starting.
If you change machines, restore the entire directory including the
`rfq-calldata` subdirectory. Keep both signed journals private.

## Deployment

Compare the existing release with the proposed build before scheduling a new
pool. A wallet or service update can use the same pool when the contracts and
configuration still match. Preserve the previous complete release and keep
withdrawals available for any older pool.

Run `just check-launch-freeze`, `just check-stark-prover` and `just build-contracts`.

For a read-only check without a signer, use the public Sepolia deployer address.

```sh
node --experimental-strip-types scripts/deploy/sepolia.ts --public-preflight
```

The command checks chain, fees, positions, prices, liquidity, creation
hashes and the deployer's balance. It reports the spend cap without opening
a journal. It rejects `--broadcast` and `--rehearse`. Repeat the operator
preflight with the signer before an approved deployment.

Load the private deployment environment with Node's `--env-file` and run
`scripts/deploy/sepolia.ts` for a read-only preflight. It checks the Sepolia
deployer, Ethereum position list, prices, funded swap pools, creation pins
and spending cap. Use `--broadcast` only for an approved deployment.

1. Reuse the pinned swap venues. Check the four funded USDC pairs before spending.
2. Mint the profile's test balances to the deployer. Wrap 0.006 Sepolia ETH, keeping 0.001 WETH for testing.
3. Deploy the Aave mock and its five reserves. Pre-fund interest with 0.005 WETH, 10 wstETH and 10,000 EURC. Monitor these balances against accrued claims and refill before exhaustion. Only USDC and USDT use the Aave faucet for shortfalls.
4. Deploy the shared Poseidon1 stack and adapters, register the twelve positions and deploy the RFQ calldata helper. Each signed transaction is journaled before broadcast.

For an existing deployment, pass `--directory` with the original private
run directory on every invocation. Keep the same build and deployer when
resuming. A new run defaults to `.local/sepolia-release`. The deployment uses
the same Python 3 directory lock as Ethereum. The operating system releases
it when the process exits. Never run two versions against one directory.
If a previous version left `broadcast.lock`, stop and reconcile the old
process, journals, pending transactions and nonce before clearing the old
lock. Never remove a journal to retry a failed step. A new rehearsal needs
a fresh directory and cannot continue a live deployment.

Run `just check-sepolia-markets` after seeding the mock pools. Verify deployment
receipts against finalized blocks. If a block hash changed, use the same journals
and confirm the canonical transaction before updating the public record.
Review `testnet-config.json`, `relayer-pins.json` and
`deployment-receipts.json` before placing them in `config/sepolia`. Keep
the signed journals private. Repeat the [release checks](MAINNET_RELEASE.md#launch-gates)
and wallet exercise with the installed service before cutover.

## Compare the deployment with the build

Use a clean checkout with `sepolia-create-gas.json` in
`seal-pool/packages/contracts/deployments/profiles`.
Run `just build-contracts` to refresh the compiler inputs. Record the commit
and keep the outputs of these comparisons separate from the signed journals.

For a local rehearsal, run `just test-sepolia-fork --keep`. When the ETH
rescue finishes, use the printed loopback address in another terminal.
Set `ETHEREUM_SEPOLIA_RPC` to that address, then run

```sh
python3 -B scripts/hash-based/audit-sepolia-runtime.py --rehearsal \
  --run .local/sepolia-fork/run
```

The script checks the latest block on the local fork and records the
origin height and hash. It evaluates the five data constructors with
read-only calls to the same local Anvil. The result is marked
`sepolia-fork` with `finalized: false`. Stop Anvil when done.

For a separately approved deployment on public Sepolia, use an HTTPS
read endpoint for `ETHEREUM_SEPOLIA_RPC`. Start an independent Anvil on
loopback port 18545 for the data constructors and run the following
comparison before copying any records into `config/sepolia`.

```sh
python3 -B scripts/hash-based/audit-sepolia-runtime.py \
  --run "${SEPOLIA_RUN:?set the existing deployment directory}"
```

Repeat with another provider. At each finalized snapshot require the same
pool, input digests, 51 canonical receipts, 28 rebuilt runtimes, eight
external code pins, 48 configuration reads and 18 creation hashes.
When the journal includes `previousDepositAddresses`, also check its
creation receipt, both runtime pins and the four links between the
original factory, its implementation and the pool. This brings the
totals to 52 receipts, ten external pins and 52 configuration reads.
The public files are `testnet-config.json`, `relayer-pins.json` and
`deployment-receipts.json`. The script reads only these three files from
the run directory. It compares the pool creation checkpoint, each named
contract, every position and both runtime inventories. The report also
identifies the two deployment profiles by SHA-256.

After review and cutover, `just check-sepolia-release` compares
the promoted files with the finalized deployment, hosted wallet and
relayer. It requires the launch freeze and rejects rehearsal reports.
Keep the funded wallet and
recovery checks in [#1](https://github.com/Polylog-Labs/seal-mono-repo/issues/1)
and [#54](https://github.com/Polylog-Labs/seal-mono-repo/issues/54) separate.
