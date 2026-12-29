# Ethereum and Base deployment handoff

> [!NOTE]
>
> **Core and margin deployments are complete on both networks.** The [Ethereum and Base pools](../../docs/protocol/DEPLOYMENTS.md#mainnet) have 12 and 7 registered positions respectively. Do not repeat either deployment or either Safe batch.

## Original core deployment procedure

Use commit [`4a4b590191cab4983f159ade130e464811d39dc5`](https://github.com/Polylog-Labs/seal-mono-repo/commit/4a4b590191cab4983f159ade130e464811d39dc5) for both runs. Each plan includes the commit, so even a documentation merge changes its digest. Use a clean checkout of this revision throughout.

**Deploy with deposits closed. Stop after verifying the inactive deployment.** Each driver sends 18 creations, verifies 21 runtimes and writes an unsigned `safe-launch.json` with every native ETH and ERC-20 listing. The pool starts with zero positions. Only the manager Safe can execute the batch and open deposits. The release owner approves deployment and activation separately for each chain.

## Prepare without a signing key

On a new laptop, start with [`make check-deploy` and the network preflight](README.md#deploy-from-a-new-laptop) from `main`. The Make commands prepare the reviewed release in `.local/deploy-4a4b59019`. Use that release checkout for the direct commands below.

`make preflight-ethereum` and `make preflight-base` show the estimated ETH cost of all 18 core creations at current fees, the modeled reserve and the deployer's balance. Safe activation and margin are separate. On a retry, keep the approved total budget including confirmed spending.

Follow the [repository setup](../../CONTRIBUTING.md). From the release checkout, use `just install`, `just build-sdk` and `just build-contracts` for a fresh build. Set two independently operated HTTPS archive RPCs per chain. Use a private primary endpoint for Ethereum.

| Input                       | Ethereum L1              | Base                 |
| --------------------------- | ------------------------ | -------------------- |
| Chain ID                    | 1                        | 8453                 |
| Primary RPC                 | `ETHEREUM_MAINNET_RPC`   | `BASE_MAINNET_RPC`   |
| Secondary RPC               | `ETHEREUM_SECONDARY_RPC` | `BASE_SECONDARY_RPC` |
| Total budget in ETH         | `ETH_BUDGET_ETH`         | `BASE_BUDGET_ETH`    |
| Default execution fee limit | Below 0.3 gwei           | Below 0.01 gwei      |
| Dependencies / launch calls | 20 / 12                  | 8 / 7                |

Both profiles pin deployer `0xDa498a7B790a01628C6b61401118FF25F92Aa1e8` and manager Safe `0x60e30eB6b7144e04C8D1636790f087D6f9Aa108f`. For a new run, choose separate, durable private directories outside the checkout. **For an existing run, set the original paths first.** Never start a new directory to recover a stopped run.

```sh
umask 077
unset SEAL_DEPLOYER_PRIVATE_KEY
export ETH_RUN="${ETH_RUN:-$HOME/.local/share/seal-mainnet/4a4b59019/ethereum}"
export BASE_RUN="${BASE_RUN:-$HOME/.local/share/seal-mainnet/4a4b59019/base}"
export ETH_PLAN=d98ef5d524e48ea66d08005679f182db1f43c206df086a21b6965911e5ced0af
export BASE_PLAN=ae77b2c47a52b79b2e03af831dd51e0ab70ebca90714f4f5d177798f289f4930
git status --porcelain
git rev-parse HEAD
just check-launch-freeze
node --experimental-strip-types scripts/deploy/ethereum.ts
node --experimental-strip-types scripts/deploy/base.ts
```

Stop on any error, dirty checkout or mismatch. Compare the commit, chain, accounts, counts and `planSha256` with the values above. Check current balances, pending nonces and [chain rules](../../docs/operations/MAINNET_RELEASE.md#deploy-with-deposits-closed). Allow for variable L1 data and operator fees on Base.

## Run or resume one chain

After deployment approval, set that chain’s total budget and provide `SEAL_DEPLOYER_PRIVATE_KEY` only to the signing process. Keep the key out of history and logs. Reserve the deployer nonce sequence for this run.

**Ethereum L1**

```sh
node --experimental-strip-types scripts/deploy/ethereum.ts --directory "${ETH_RUN:?}" --broadcast --plan-sha256 "${ETH_PLAN:?}" --budget "${ETH_BUDGET_ETH:?}"
```

**Base**

```sh
node --experimental-strip-types scripts/deploy/base.ts --directory "${BASE_RUN:?}" --broadcast --plan-sha256 "${BASE_PLAN:?}" --budget "${BASE_BUDGET_ETH:?}"
```

**After interruption, repeat the same command with the same directory.** Keep a private backup of `deployment-journal.json`. It records signed bytes before submission. The driver rechecks completed steps, waits for pending transactions and can resend identical bytes if a transaction drops. Inspect the saved hash and nonce on timeout. A lower fee ceiling cannot reprice a saved signature. Stop on a revert, an unexpected nonce, a changed plan or a runtime mismatch. Never clear the journal.

## Verify before the Safe signs

Wait for finality. Keep the original `deployment-candidate.json` and `safe-launch.json` in the private run directory. Unset the key and run both checks for the selected chain. A failed check leaves any earlier report intact. Stop if either check fails.

**Ethereum L1**

```sh
unset SEAL_DEPLOYER_PRIVATE_KEY
node --experimental-strip-types scripts/deploy/ethereum.ts --directory "${ETH_RUN:?}" --verify &&
  just check-ethereum-candidate --candidate "$ETH_RUN/deployment-candidate.json" --launch "$ETH_RUN/safe-launch.json" \
    > "$ETH_RUN/before-ethereum.json.tmp" &&
  mv "$ETH_RUN/before-ethereum.json.tmp" "$ETH_RUN/before-ethereum.json"
```

**Base**

```sh
unset SEAL_DEPLOYER_PRIVATE_KEY
node --experimental-strip-types scripts/deploy/base.ts --directory "${BASE_RUN:?}" --verify &&
  just check-base-candidate --candidate "$BASE_RUN/deployment-candidate.json" --launch "$BASE_RUN/safe-launch.json" \
    > "$BASE_RUN/before-base.json.tmp" &&
  mv "$BASE_RUN/before-base.json.tmp" "$BASE_RUN/before-base.json"
```

Check the chain, pool, manager, owners and threshold in the two-provider report. Confirm zero registrations. Keep the candidate and file hashes, `launch.nonce` and `launch.safeTxHash`. Compare the nonce and Safe hash on each signing device and inspect every call below.

## Review the ETH and ERC-20 listings

Use the complete generated file for each chain. Every call targets the verified pool with zero value and calls `registerPosition(token, mode)`. Each mode takes one call, in the order shown. Idle is `0` and Aave is `1`. The zero address represents native ETH. ETH lending uses the WETH reserve, so WETH itself has only an idle position.

### Ethereum L1 · 12 calls

| Calls | Asset  | Token address                                | Modes in order |
| ----- | ------ | -------------------------------------------- | -------------- |
| 1–2   | ETH    | `0x0000000000000000000000000000000000000000` | Aave, idle     |
| 3–4   | USDC   | `0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48` | Aave, idle     |
| 5–6   | USDT   | `0xdAC17F958D2ee523a2206206994597C13D831ec7` | Aave, idle     |
| 7     | WETH   | `0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2` | idle           |
| 8     | WBTC   | `0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599` | idle           |
| 9–10  | wstETH | `0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0` | idle, Aave     |
| 11–12 | EURC   | `0x1aBaEA1f7C830bD89Acc67eC4af516284b1bC33c` | idle, Aave     |

### Base · 7 calls

| Calls | Asset  | Token address                                | Modes in order |
| ----- | ------ | -------------------------------------------- | -------------- |
| 1–2   | ETH    | `0x0000000000000000000000000000000000000000` | idle, Aave     |
| 3–4   | USDC   | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` | idle, Aave     |
| 5     | WETH   | `0x4200000000000000000000000000000000000006` | idle           |
| 6–7   | wstETH | `0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452` | idle, Aave     |

Check the [Ethereum profile](../../seal-pool/packages/contracts/deployments/profiles/ethereum.json) and [Base profile](../../seal-pool/packages/contracts/deployments/profiles/base.json) for the underlying reserves. Base uses native USDC. Registrations are [permanent](../../seal-pool/packages/contracts/deployments/LISTING.md). Reject a partial, reordered or edited batch.

## Hand off to the release owner

Give the release owner the inactive candidate, unsigned batch and verification report. Before signing, check the [launch gates](../../docs/operations/MAINNET_RELEASE.md#launch-gates) and obtain separate activation approval for that chain.

After the authorized batch executes and finalizes, repeat the two-provider check with the original files, `--activated` and the reviewed `--nonce`. Compare the hashes, execution receipt and ordered registrations. Follow the [Ethereum steps](../../docs/operations/MAINNET_RELEASE.md#independently-check-the-deployment-before-opening-deposits) or [Base steps](README.md#verify-and-activate) to finalize the wallet and relay records before publication.

## Deploy the margin adapters

The current [Ethereum](../../docs/protocol/DEPLOYMENTS.md#ethereum-margin-contracts) and [Base](../../docs/protocol/DEPLOYMENTS.md#base-margin-contracts) margin adapters are already deployed.

For a new deployment, return to the checkout on `main` after core finalization. Run `make preflight-ethereum-margin` or `make preflight-base-margin` with the matching core run directory. Review the new digest and budget, then [deploy, verify and finalize margin](README.md#deploy-margin-with-make). Each chain adds four creation transactions in a separate journal. Keep the original core records and use the extended wallet file for publication. No additional Safe batch is required.
