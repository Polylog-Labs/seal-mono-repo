# Finding and replaying tests

Run commands from the checkout root with the [pinned tools](../../CONTRIBUTING.md).
Use `just install` once for the JavaScript workspace. For a manual wallet walkthrough, see
[the checklist](TEST_CHECKLIST.md).

## Local checks

| What you changed                                                    | Where the tests live                                                                  | Command                                                                                                                          |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Repository policy, builds, release records, probes and wire formats | [unit](unit/)                                                                         | `just test-repository`                                                                                                           |
| Deployment plans, chain reads, listings, journal and custody        | [deploy](deploy/)                                                                     | `just test-deploy`                                                                                                               |
| Wallet, SDK or landing page                                         | Tests beside the package sources                                                      | `just test-web`, `just test-sdk` or `just test-landing`                                                                          |
| Browser interactions                                                | [Wallet](../../apps/web/e2e/) and [landing](../../apps/landing/e2e/) Playwright specs | For the landing page, install Playwright Chromium and run `(cd apps/landing && CI=1 npx playwright test e2e/fee-ticker.spec.ts)` |
| Relayer                                                             | [Rust service](../../intent-service-rs/src/)                                          | `just test-intent-service -- --test-threads=1` with Rust 1.94.1                                                                  |
| Prover and aggregation                                              | [Crates](../../crates/)                                                               | `(cd crates && cargo test --release --locked -p seal-core client_bounds)` with the pinned nightly                                |
| Pool, adapters and verifiers                                        | [Forge](../../seal-pool/packages/contracts/test/seal/)                                | `just test-contracts-unit --threads 1` with Forge 1.5.1                                                                          |

Run `just audit-contracts` to analyze the contracts with Slither, using Forge 1.5.1 and
[uv](https://docs.astral.sh/uv/). Each high or medium finding needs one entry under the
matching check in [the reviewed list](../../config/slither-reviewed.json) and a reason for
accepting it. Remove entries when the report no longer contains them. The contracts
package's `slither.config.json` excludes dependencies and generated verifiers.
To recheck a saved report, run `just audit-contracts .local/slither/report.json`.

Put each new local script test in a `*.test.ts` file directly under `unit/` or `deploy/`.
Both commands discover files automatically. Use [fixtures](fixtures/) for shared data,
[support](support/) for helpers and [checks](checks/) for standalone tool checks.

Run `just test-sdk test/withdrawal.test.ts test/batch.test.ts` for the
[wallet-paid](../../seal-pool/packages/sdk/test/withdrawal.test.ts) and
[batched](../../seal-pool/packages/sdk/test/batch.test.ts) withdrawal flows.
These tests simulate prover and chain responses to exercise signing, retries and
recovery. The SDK fork suite below uses the pinned prover and mined receipts.
`just typecheck` checks both the tests beside the SDK sources and the separate
[`test/` directory](../../seal-pool/packages/sdk/test/).

Run `just test-script-coverage` to measure line, branch and function coverage with Node's
test runner. It runs both suites one file at a time and reports only the `scripts/lib/*.ts`
modules they load. Compare the file lists as well as the totals between runs. A library
that was never imported is absent from the report.

## Measure TypeScript coverage

Run one command at a time. Each Vitest run writes `index.html` for browsing uncovered
branches and `coverage-summary.json` for comparing counts under `.local/coverage/`.
The commands include source files with zero hits and exclude tests and declarations.

| Command                                | Report directory | What it measures                                                            |
| -------------------------------------- | ---------------- | --------------------------------------------------------------------------- |
| `just test-sdk-coverage`               | `sdk`            | SDK TypeScript sources                                                      |
| `just test-web-coverage`               | `web`            | Wallet TypeScript and TSX sources and server handlers, excluding test setup |
| `just test-landing-coverage`           | `landing`        | Landing page TypeScript modules at the package root and under `src/`        |
| `just test-sdk-fork-coverage 26614174` | `sdk-fork`       | SDK unit tests plus the wallet and statement scenarios on local Anvil forks |

For the last command use Foundry 1.5.1 and an Ethereum archive RPC as described
[below](#integration-and-release-runs). Set `ETHEREUM_MAINNET_RPC` to override the
profile's public RPC. Both scenarios use the supplied Ethereum block, the pinned prover
and local contracts. Vitest resolves the SDK imports to TypeScript so the two scenarios
and the unit tests contribute to the same counters. Run `just test-stark-sdk` and `just test-statement-fork`
separately to exercise the built package.

Compare the SDK reports by looking at the same files on the same revision. Adding their
percentages would double count the unit tests. Browser tests, Rust, WASM and Solidity
execution are outside these reports. A filter passed to a unit command replaces that
package's report with the result for the selected tests.

## Replay a randomized case

The position test derives 256 examples from a seed. A failure prints the seed and case
index. Rerun with the same seed to regenerate the same sequence. Forge prints its own
fuzz seed on failure. Keep the seed, run count, tool version and Git revision together.

```sh
SEAL_TEST_SEED=positions-v1 just test-deploy --test-name-pattern='position IDs'
just test-contracts-unit --threads 1 --match-test testFuzz_yield_quotes_and_fee_split --fuzz-seed 0x145
```

The share test exercises the real pool accounting with mock lending and verification
contracts. Run `just test-contracts` for the default stateful invariants and
`just test-contracts-invariants` for longer campaigns. Some suites require a fork.
Check the skipped count. On a small host, run one proving or Forge job at a time.

Run `just test-contracts-warnings` with the pinned Forge 1.5.1 to inspect the raw
solc diagnostics. The production exception list is empty. Only test and script
contracts that embed creation code may exceed the size limits.

Run `just test-contracts-lints /path/to/forge` with Forge 1.11.0 to check the newer
lint rules. Forge 1.5.1 rejects their names in directives, so the affected
statements use local directives without rule names. The check runs twice in a
temporary copy. It first rejects warnings and unused directives, then removes
those unnamed directives and compares each rule's diagnostics with
`config/forge-lint-reviewed.json`. Each digest covers the sorted file paths and
flagged source lines, including duplicates. Review the reported lines and their
inline explanations before changing any digest.

## Test the wallet on a local fork

Use Foundry 1.5.1, Rust 1.94.1 and local PostgreSQL binaries. The launcher starts a
private database, Anvil, the relayer and Vite. Use the public RPC for market
quotes at the fork block to avoid slow reads through Anvil. The browser sees
`SEAL_FORK_MARKET_RPC`, so keep credentials out of that URL.

```sh
profile=seal-pool/packages/contracts/deployments/profiles/ethereum.json
SEAL_FORK_MARKET_RPC=$(jq -er .publicRpc "$profile") just dev-fork --maker live
```

Open the printed web URL and choose **Devnet fork**. The maker trades on local
Anvil (chain 31337). Use the printed test keys only on this fork. Deposit in
**Shield** to fund a private balance. Check the running stack with
`jq '{webUrl, rpcUrl, relayerUrl, chainId, pool, executor}' .local/position-fork/stack.json`.

Run the browser tests in a second terminal. To skip private quotes, start the fork
with `--maker off` and omit `rfq.spec.ts`.

```sh
npx --no-install playwright install chromium
npx --no-install playwright test -c apps/web/playwright.fork.config.ts hash-based-core.spec.ts rfq.spec.ts
```

Press Ctrl-C in the first terminal to stop. Each start creates a fresh pool.

## Check the Sepolia relayer

Follow the [wallet setup](../../README.md#run-the-sepolia-wallet-locally).
Compare the relayer with the selected deployment before testing. The first
check prints `true` on a match. For private quotes the maker should report
`quoting`.

```sh
config=config/sepolia/testnet-config.json
origin=$(jq -er .relayerUrl "$config")
curl -fsS "$origin/relay/info" | jq -se --slurpfile config "$config" '
  length == 1 and (.[0].chainId | tonumber) == $config[0].chainId and
  (.[0].pool | ascii_downcase) == ($config[0].pool | ascii_downcase)'
curl -fsS "$origin/relay/health" | jq -er '.maker.state'
```

For a local Sepolia relayer, follow the [operator runbook](../../docs/operations/SEPOLIA_SANDBOX.md).
Serve the wallet and API on one HTTPS origin. Set `SEAL_TESTNET_RUN` to a
directory under `.local/` with a copy of `testnet-config.json`. In that copy,
set `relayerUrl` to the origin, enable `relayerDiscoverKey` and remove
`relayerSubmissionKey` and `relayers`.

## Test Aave on Ethereum and Base forks

Run the [Solidity tests](../../seal-pool/packages/contracts/test/fork/AaveProductionFork.t.sol)
on both networks or select one network and pass additional Forge flags.

```sh
just test-aave-forks
just test-aave-forks ethereum -vv
just test-aave-forks base -vv --match-test 'WithoutRelayer'
```

The [deployment profiles](../../seal-pool/packages/contracts/deployments/profiles/)
supply the default blocks and public RPCs. Set `ETHEREUM_MAINNET_RPC` and
`BASE_MAINNET_RPC` to use your own archive endpoints. To repeat a run at other
heights, set `SEAL_AAVE_ETHEREUM_BLOCK` and `SEAL_AAVE_BASE_BLOCK` to decimal
block numbers. Use `-vv` to see the blocks and payouts in token base units.

Forge creates the hash-checked production contracts on disposable forks. The
tests simulate owner approvals and submit the listing batch through the
configured Ethereum Safe. Base has no configured manager, so the test creates
a 2-of-2 SafeL2 on the fork. No transactions are broadcast.

The suite funds test accounts with Forge and uses the fork's actual reserves,
tokens and Uniswap V3 pools. It checks every listed position, conversions,
private transfers and change, swaps, limit orders and RFQ settlement. Forge
advances time at the rates available on the fork. These payouts illustrate
simulated conditions only.

The direct exit tests send funds to a different address without a relayer.
They cover spending against the current tree in one transaction, rebuilding
a proof after another deposit, and committing a root in advance so a prepared
exit stays usable as the tree changes.

This opt-in command enables Forge FFI to run the locally built `seal-stark`
CLI. The tests rebuild the commitment tree from pool events and generate
fresh proofs without a relayer or indexer. The runner removes its temporary
notes and event files on exit.

## Integration and release runs

[Integration tests](integration/) include local fork, relayer recovery and wallet exercises.
See the [integration guide](../../docs/INTEGRATION.md) for the fork and real service.
With Foundry 1.5.1 and an Ethereum archive RPC, run `just test-seal-fork --block 26614174`
to replay the deployment journal, listing and deposit checks at a fixed block. Anvil
receives every transaction. The upstream RPC supplies historical state.
Run `just test-margin-ui-fork ethereum` or `just test-margin-ui-fork base` for local Aave and Uniswap round trips with both funding routes and the Rust relayer. Set `MARGIN_FORK_BLOCK` to replay a specific block. Use `just full-e2e-test --margin margin.spec.ts` for the Chromium flow with real signatures, proofs, USDC sponsor payments and closes. See the [margin account guide](../../seal-pool/packages/contracts/src/contracts/margin/README.md).

`just test-release-prover` uses the pinned browser prover and compiled EVM verifiers.

To refresh gas with a native release on a clean Linux checkout, build it with
`just build-release-native`. Set `ETHEREUM_MAINNET_RPC` to a read-only archive endpoint.
Run `just measure-release-gas .local/release-native --threads 1`. Keep 6 GB free for
prover scratch. This deploys a fresh pool on local Anvil. It checks the three files
against `native.json` and the source commit before the run and before writing
`config/measured-gas.json`. Save the `MEASURED_GAS_INPUTS` line with the receipts.
The separate `--rehearsal` mode verifies an existing deployment and cannot write prices.

For a full Forge run, set `ETH_RPC_URL` to a read-only Ethereum archive endpoint.
Run `just test-contracts-release 26614174 0x145` with the desired block and hex seed.
This builds the locked CLI, checks the pinned browser prover and generates fresh proof
files. It runs the contract suite on one thread and fails if any case skips. Temporary
proof inputs are removed on exit. The seed reproduces the randomized test inputs.
Proof masks still use fresh randomness. Only the adapter and margin fork suites
read Ethereum state. Accounting tests that use mock verifiers still use them.

The [release runbook](../../docs/operations/MAINNET_RELEASE.md) tracks the separate
operator and funded staging checks. Keep live transactions out of the local suites.
