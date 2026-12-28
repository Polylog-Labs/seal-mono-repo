# Base and Ethereum deployments

For release `4a4b59019`, use the [deployment handoff](HANDOFF.md) for plan digests, restart commands and the ordered ETH and ERC-20 listings on each chain.

Use the same reviewed commit for preflight, deployment, recovery and finalization. Each core deployment sends 18 contract creation transactions. Constructors create three additional contracts for a total of 21 verified runtimes. Neither driver deploys test tokens, faucets or simulated lending markets. Only a separate transaction through the pool-manager Safe can register positions and open deposits.

| Network           | Driver                     | Primary and secondary RPC settings                  | Default execution fee limit |
| ----------------- | -------------------------- | --------------------------------------------------- | --------------------------- |
| Base, chain 8453  | [base.ts](base.ts)         | `BASE_MAINNET_RPC` and `BASE_SECONDARY_RPC`         | below 0.01 gwei             |
| Ethereum, chain 1 | [ethereum.ts](ethereum.ts) | `ETHEREUM_MAINNET_RPC` and `ETHEREUM_SECONDARY_RPC` | below 0.3 gwei              |

The [Base profile](../../seal-pool/packages/contracts/deployments/profiles/base.json) proposes seven positions. ETH, native USDC and wstETH each have idle and Aave positions. WETH has one idle position. ETH lending uses the WETH reserve. The [Ethereum profile](../../seal-pool/packages/contracts/deployments/profiles/ethereum.json) specifies twelve positions.

Both profiles fix the [pool manager Safe](../../docs/operations/MULTISIGS.md) at `0x60e30eB6b7144e04C8D1636790f087D6f9Aa108f` and the live deployer at `0xDa498a7B790a01628C6b61401118FF25F92Aa1e8`. Each network has independent balances, nonces and approvals. Check the Safe owners and threshold separately on each network. A change to either account requires a new plan digest.

The drivers write local records. They never publish a wallet or start a relayer. Wallet builds select one network at a time. Ethereum is the default. Use `--network base` with the Base records for a Base build. Each network needs its own reviewed wallet and exit path.

## Deploy from a new laptop

From the root of a full clone of `main` on a private machine, run this before adding a key.

```sh
make check-deploy
```

The local check needs Git, Make, [Node.js](../../config/node-version) and npm, just 1.59.0, Python 3 with `fcntl` and Forge 1.5.1. It checks the reviewed commit, launch freeze and prover without reading `.env`, installing dependencies or contacting an RPC. If another Forge comes first on `PATH`, the Make commands use the installed 1.5.1 under `FOUNDRY_DIR` (default `~/.foundry`) for that command only. If missing, run `foundryup --install 1.5.1` and repeat the check.

Next, run the preflight for the network you intend to deploy. This checks the contract build and the live network.

| Network     | Read-only check           | Live deployment or resume |
| ----------- | ------------------------- | ------------------------- |
| Ethereum L1 | `make preflight-ethereum` | `make deploy-ethereum`    |
| Base        | `make preflight-base`     | `make deploy-base`        |

Each Make preflight estimates the cost of a **full run**, even after an interruption. It prices [gas measured in the release rehearsals](rehearsal-gas.json) at the [current base fee plus the driver's priority fee](https://ethereum.org/developers/docs/gas/). On [Base](https://docs.base.org/specifications/transactions/network-fees) it also queries the gas oracle for each unsigned transaction's L1 data and operator fees. The core estimate covers 18 creations and excludes Safe activation and margin.

Compare the estimate with the deployer's balance and the modeled reserve. The reserve sums the padded gas limits at the driver's fee ceiling and adds headroom for Base fees. Actual costs can change. The estimate sets no budget. If fee data is unavailable, the preflight prints a warning and keeps the plan intact. Retry before choosing a budget.

For a live deployment, create a private `.env` in the repository root. Put the pinned deployer's hex private key after the equals sign. The `0x` prefix is optional.

```dotenv
DEPLOYER_KEY=
```

Keep the file out of Git and restrict it to your account with `chmod 600 .env`. Use a separate checkout from the relayer. The [launcher](mainnet.ts) reads the file as data and supplies the key to the signing command. The read-only checks need no key.

**The deploy commands spend real ETH.** Enter the approved total budget in ETH when prompted. To skip the prompt, set `ETH_BUDGET_ETH` or `BASE_BUDGET_ETH` in `.env` for the selected network. A configured budget lets the command broadcast immediately after its checks. You can also set the primary RPC in `.env` using the variable in the table above.

On first use, Make prepares the [reviewed commit](https://github.com/Polylog-Labs/seal-mono-repo/commit/4a4b590191cab4983f159ade130e464811d39dc5) in `.local/deploy-4a4b59019`, installs the locked dependencies and builds the contracts. The plan hashes are pinned to that commit. Your current branch stays in place.

Watch the terminal for gas waits, transaction hashes and verified creations. Each verified line shows the contract address, block and cumulative ETH spent against the approved budget. Base includes data and operator fees on the live network. A restart counts each confirmed creation once. The completion summary lists the directly deployed contracts. The receipt records also cover contracts created by constructors.

During deployment, Make reports the current step every 30 seconds. At `18/18` the core creations are confirmed. Keep the process running while it rechecks receipts, contracts, the Safe and listing events and writes `deployment-candidate.json` and `safe-launch.json`. Wait for `Deployment complete`. A slow RPC can take several minutes. If needed, stop with Ctrl+C, wait for the process to exit and resume with a reliable RPC for the same chain.

With a saved journal, Make retries RPC outages and failed calls during gas estimation or pre-send checks after 15, 30 and 60 seconds. Each retry uses the same plan, directory and total budget. Ctrl+C cancels the wait. A changed journal, confirmed revert, nonce conflict or budget failure stops the command. Investigate repeated failures before resuming.

**Resume with the same command and the same private run directory.** Keep the same deployer and enter the approved total budget for the entire run, including ETH already spent. The defaults are `~/.local/share/seal-mainnet/4a4b59019/ethereum` and `~/.local/share/seal-mainnet/4a4b59019/base`. If a run already started elsewhere, restore the entire original directory including `deployment-journal.json` before continuing. For a custom path, export `ETH_RUN` or `BASE_RUN` in your shell. Never start a new journal for a partial deployment.

Deposits stay closed. Keep `deployment-candidate.json` and `safe-launch.json` in the run directory. Before the Safe signs anything, export that directory as `ETH_RUN` or `BASE_RUN` and follow the [verification procedure](#verify-and-activate) from `.local/deploy-4a4b59019` with the signing key unset.

For a launch with margin, return to the original checkout once the Safe activation has finalized. Complete the [margin deployment](#deploy-margin-with-make) before publishing the wallet.

## Build and rehearse

Follow the [repository setup](../../CONTRIBUTING.md). The deployment lock needs Python 3 and a local filesystem with advisory locks. Use archive RPCs for historical state. Run from the repository root.

```sh
just build-contracts
just check-ethereum-build
just test-deploy
just test-production-deployment base
just test-production-deployment ethereum
```

The build check covers both chains' common creation pins. The last two commands launch their own local Anvil forks and keep all writes on loopback. Pass `--block NUMBER` to select a more recent block. The tests rehearse the gas wait, an interruption, a completed run, replacement blocks, Safe approval, finalization, deposits into both ETH positions and a root commit. Both tests use the deployed Safe at the pinned fork block and a local deployment account. They simulate approvals only inside the fork.

## Check a live plan without signing

The drivers default to the public endpoint in each profile. Use a trusted private HTTPS endpoint for deployment, especially on Ethereum where the public endpoint can rate-limit preflight reads. When an endpoint keeps rate-limiting, the driver stops with "RPC unavailable. Retry with the same deployment directory."

```sh
node --experimental-strip-types scripts/deploy/base.ts
node --experimental-strip-types scripts/deploy/ethereum.ts
```

The default mode makes read-only calls. Compare the commit, chain, deployer, manager, creation count, dependencies, positions and `planSha256` with the reviewed release. The Base digest includes the manager and the common creation hashes. Check the [launch requirements](../../docs/operations/MAINNET_RELEASE.md) separately. A successful preflight is insufficient authorization for production.

## Deploy and resume

Use a separate private directory for each network. Keep other transactions off the deployment account during the run. Matching CREATE addresses on both chains require the same starting nonce and creation order. Back up the directory securely. The journal contains signed transaction bytes. Keep the journal out of Git and away from public artifacts.

When calling a driver directly for a separately approved broadcast, supply the account through `SEAL_DEPLOYER_PRIVATE_KEY` in the signing process environment. Use a clean checkout and the reviewed digest for **that network**. The examples use distinct run directories, ETH budgets and plan digests. Run only the approved command.

```sh
node --experimental-strip-types scripts/deploy/base.ts \
  --directory "$BASE_RUN" --broadcast --plan-sha256 "$BASE_PLAN" --budget "$BASE_BUDGET_ETH"

node --experimental-strip-types scripts/deploy/ethereum.ts \
  --directory "$ETH_RUN" --broadcast --plan-sha256 "$ETH_PLAN" --budget "$ETH_BUDGET_ETH"
```

For a manually managed local rehearsal, use a loopback Anvil fork with the matching chain ID. Replace `--broadcast --plan-sha256 DIGEST` with `--fork`, use a separate directory and leave the live key unset.

- The driver waits until base fee plus priority fee is strictly below the limit. Use `--max-gwei DECIMAL` to override the network default. The signed EIP-1559 maximum is one wei below that limit. Each estimate gets 20% headroom and must fit the transaction cap and half the current block.
- The ETH budget covers the full run. The driver accounts for confirmed spending and reserves the next transaction at its signed maximum. On Base it also reserves twice the estimated [L1 data and operator charges](https://docs.base.org/specifications/transactions/network-fees) and reconciles them at inclusion. Those extra charges can change after signing and have no hard cap in the signed transaction.
- Every signature is saved before broadcast. The driver checks the canonical receipt, predicted CREATE address and exact runtime, including immutables and constructor-created children, before proceeding.
- Preflight refuses to start a run once the chain's headers carry Amsterdam (Glamsterdam) fields, because the largest creations no longer fit under [EIP-8037](https://eips.ethereum.org/EIPS/eip-8037). Finish and finalize the Ethereum run before Glamsterdam activates. Base's block gas limit is 40 million, so a Base upgrade that adopts EIP-8037 would block the same creations. A run whose journal has recorded a step is not refused, but it stops at the first creation that no longer fits. See [Deploy with deposits closed](../../docs/operations/MAINNET_RELEASE.md#deploy-with-deposits-closed).
- After interruption, run the **same command in the same directory**. A known transaction is awaited. A dropped transaction can be sent again with identical bytes, nonce and hash. A lower price limit cannot reprice a pending signature. If confirmation times out, inspect the saved hash and nonce before resuming. A revert, mismatched code, unrelated pending nonce or changed chain requires investigation. Never clear the journal to get past a failed check.

## Print the unsigned Safe batch

After `Deployment complete`, run one command from the repo root on the deployment laptop.

```sh
make output-l1-json
make output-base-json
```

Each command prints only that network’s original `safe-launch.json`. It uses the same run directory as deployment, including `ETH_RUN` or `BASE_RUN` overrides. No key, network or push is needed. To save an import file, use `make output-l1-json > ethereum-safe.json` or `make output-base-json > base-safe.json` outside the private run directory. Complete the checks below before signing.

## Verify and activate

Wait for finality. Unset the deployer key. `--verify` checks the original inactive candidate and unsigned batch against the primary RPC, including the Safe hash and nonce. The release comparison uses two independently operated HTTPS archive providers. Set both RPC variables from the table. A source freeze mismatch stops the release comparison and requires reconciliation before signing.

```sh
node --experimental-strip-types scripts/deploy/base.ts \
  --directory "$BASE_RUN" --verify
just check-base-candidate \
  --candidate "$BASE_RUN/deployment-candidate.json" --launch "$BASE_RUN/safe-launch.json" \
  > "$BASE_RUN/before-base.json"
```

Keep the reports in the run directory. A report left in the checkout stops the next `--broadcast`, which requires a clean checkout. Review the original file and the complete ordered calls with the Safe owners. Compare the nonce and `launch.safeTxHash` on the signing device or Safe interface. Only the release owner can authorize opening deposits. The owner who executes the batch should not sign it beforehand, so that nobody else can submit it with the collected signatures. After the Safe executes the full batch and it finalizes, reuse the original records and reviewed nonce.

```sh
nonce=$(jq -er '.launch.nonce' "$BASE_RUN/before-base.json")
just check-base-candidate \
  --candidate "$BASE_RUN/deployment-candidate.json" --launch "$BASE_RUN/safe-launch.json" \
  --activated --nonce "$nonce" > "$BASE_RUN/after-base.json"
jq -se '.[0].candidateSha256 == .[1].candidateSha256 and
  .[0].launch.safeTxHash == .[1].launch.safeTxHash and
  .[0].launch.fileSha256 == .[1].launch.fileSha256 and
  .[1].launch.execution != null' "$BASE_RUN/before-base.json" "$BASE_RUN/after-base.json"
node --experimental-strip-types scripts/deploy/base.ts \
  --directory "$BASE_RUN" --finalize --site "$BASE_SITE" --nonce "$nonce"
```

Use the [Ethereum procedure](../../docs/operations/MAINNET_RELEASE.md#independently-check-the-deployment-before-opening-deposits) for chain 1. The site JSON supplies public `rpcUrl` and `relayerUrl` values without credentials. If a pinned external contract changes after activation, add `--block N` to `--finalize` with a finalized block after the activation and before the change, as in [Finalize and publish](../../docs/operations/MAINNET_RELEASE.md#finalize-and-publish). The manager Safe is still checked at the finalized head. Review `mainnet-config.json`, `relayer-pins.json` and `deployment-receipts.json` before any promotion. Keep the original candidate and Safe file for comparison.

## Optional margin and looped yield

The extension uses a finalized pool and its existing `transactForAction` entry point. It needs no change to the core deployment, verifiers or listing batch. Keep the original run directory intact. Use a new directory for each chain and generation, and the same input file for all four steps. The preflight digest covers the reviewed commit, wallet file, network profile, dependencies, initial fee and creation code.

### Deploy margin with Make

Run one column in order from the checkout with `make check-deploy`. Use the same root `.env` and deployer as for that chain's core. Only the deploy step signs. The Safe does not need to register the adapters.

| Step                      | Ethereum L1                      | Base                         |
| ------------------------- | -------------------------------- | ---------------------------- |
| Check the finalized pool  | `make preflight-ethereum-margin` | `make preflight-base-margin` |
| Deploy or resume          | `make deploy-ethereum-margin`    | `make deploy-base-margin`    |
| Verify after finality     | `make verify-ethereum-margin`    | `make verify-base-margin`    |
| Write the extended wallet | `make finalize-ethereum-margin`  | `make finalize-base-margin`  |

Run the margin preflight after the Safe execution finalizes. If the original core directory has no `mainnet-config.json`, the preflight runs the pinned core finalizer with `deployment-candidate.json`, `safe-launch.json` and the reviewed nonce `0` for this release. It checks the receipts, execution and positions at a finalized block before writing the three local core records. If finality is pending, retry the same preflight. An existing wallet stays unchanged.

The generated wallet uses the network’s public PublicNode RPC and `https://intent.sealpool.app`. Private RPC settings stay out of the wallet. Preparing the files requires no running relayer and publishes nothing. Before publishing a wallet, check that its relayer serves the correct chain and pool. For custom site settings or another activation nonce, [finalize the core manually](#verify-and-activate) first.

Each margin preflight estimates the cost of its four creations separately, using the finalized pool configuration.

Check the chain, pool, deployer and four creations in the preflight. For the launch wallets, Make supplies the reviewed margin plan for that chain. The only prompt is the total margin budget in ETH. The driver checks the plan against the exact finalized wallet and release before signing. If it differs, stop and check the wallet and release.

For noninteractive operation, set `ETH_MARGIN_BUDGET_ETH` or `BASE_MARGIN_BUDGET_ETH`. With the budget set, the deploy step can broadcast immediately after its checks. Only set `ETH_MARGIN_PLAN` or `BASE_MARGIN_PLAN` to override the default for a separately reviewed custom wallet.

Make reads `mainnet-config.json` from the core run directory. By default, it appends `-margin` to that directory's path for the new journal and output, for example `~/.local/share/seal-mainnet/4a4b59019/base-margin`. For custom paths, export `ETH_RUN` and `ETH_MARGIN_RUN` or `BASE_RUN` and `BASE_MARGIN_RUN` in the shell. On a retry, keep the same source file and restore the complete margin directory including its original journal.

### Rehearse or run the driver directly

The commands below illustrate a **local Base rehearsal**. Point `BASE_MAINNET_RPC` at the same loopback fork used for the finalized pool. For Ethereum, substitute `ethereum.ts`, the Ethereum RPC variable and its own files. The first command reads the network and prints the plan.

```sh
node --experimental-strip-types scripts/deploy/base.ts \
  --margin "$BASE_RUN/mainnet-config.json" --directory "$BASE_MARGIN_RUN"
node --experimental-strip-types scripts/deploy/base.ts \
  --margin "$BASE_RUN/mainnet-config.json" --directory "$BASE_MARGIN_RUN" --fork --budget 1
node --experimental-strip-types scripts/deploy/base.ts \
  --margin "$BASE_RUN/mainnet-config.json" --directory "$BASE_MARGIN_RUN" --verify
node --experimental-strip-types scripts/deploy/base.ts \
  --margin "$BASE_RUN/mainnet-config.json" --directory "$BASE_MARGIN_RUN" --finalize
```

For an independently approved live deployment, use the live pool records. Replace `--fork` with `--broadcast --plan-sha256 "$MARGIN_PLAN"` and use the approved budget. Follow the same signing, journal recovery and finality procedure as the core driver. Verify and finalize without the signing key. Margin finalization reuses the existing site settings and never submits a Safe transaction.

Four creations deploy `MarginFees`, the wallet and pool adapters and `SealMarginSponsor`. Both adapters create their own account implementation. Ethereum also gets two Lido staking helpers. Check the four transaction hashes and eight Ethereum or six Base runtime pins in `margin-receipts.json`. Both [closing rates](../../docs/operations/MULTISIGS.md#optional-margin-fees) start at 2 bps.

Finalization writes the extended `mainnet-config.json` to the new directory. Stage it alongside the original `deployment-receipts.json` and `relayer-pins.json` for the wallet verifier. Run `node --experimental-strip-types scripts/build/build-web.ts --target mainnet --network base --rehearsal "$BASE_MARGIN_RUN"` for the local build. A live build uses the three reviewed public files under `config/base/` or `config/ethereum/` and omits `--rehearsal`. Use the same verified wallet file to prepare the [relayer](../../intent-service-rs/README.md#margin-sponsorship). Keep private journal files out of the published inputs.

To replace the adapters, pass the latest extended wallet as the next input. The app uses the new generation for openings and retains prior generations for discovery and exits. The adapters are immutable. Marking an older generation as exit-only changes client behavior and does not disable calls from other clients.
