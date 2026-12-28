# Ethereum mainnet deployment

> [!NOTE]
>
> The [Ethereum and Base pools](../protocol/DEPLOYMENTS.md#mainnet) are deployed. The manager Safe registered all approved positions on each chain. Do not repeat either deployment or registration batch. The [release checks](#deployment-evidence) cover both chains. The hosted wallet still uses Sepolia.

For a future release, deploy with deposits closed. Follow the [launch gates](#launch-gates) and verify the [Safe transaction](#independently-check-the-deployment-before-opening-deposits) before [activation](#opening-deposits).

Use the release commit and the records for the target chain and pool. Keep fork rehearsals, funded Sepolia receipts and live Ethereum observations separate.

## Launch gates

These five gates are the complete list for opening deposits. Each one passes or fails on a command or a record. When a gate passes, replace "Open" with the full commit and the date.

| Gate | How to pass it | Passed on |
| --- | --- | --- |
| Build | `just check-ethereum-build` on the release commit. The regenerated verifiers, prover, proof prefix, gas catalog, creation hashes and size limits match the Ethereum profile. | `25ede34f1840e5c09708ee8517c241ed941aa3e7`, 2026-12-26 |
| Tests | `just test` on the same commit. | `25ede34f1840e5c09708ee8517c241ed941aa3e7`, 2026-12-26 |
| Fork rehearsal | On a chain-1 fork, deploy and activate, exit every listed position and make one holder exit with the relayer offline. Follow the [rehearsals](MAINNET_REHEARSALS.md). | `25ede34f1840e5c09708ee8517c241ed941aa3e7`, 2026-12-26 |
| Sepolia | A funded run through the wallet on [Sepolia](SEPOLIA_SANDBOX.md) with the same binaries and key ([#54](https://github.com/Polylog-Labs/seal-mono-repo/issues/54)). | `4a4b590191cab4983f159ade130e464811d39dc5`, 2026-12-28 |
| Deployment check | `just check-ethereum-candidate` against two independent RPCs [before the Safe signs](#independently-check-the-deployment-before-opening-deposits), and again after activation. | `4a4b590191cab4983f159ade130e464811d39dc5`, 2026-12-28 |

A change to the contracts, circuits, prover or verifier key reopens the first three gates. A change to the wallet or the relayer alone reopens Tests, Fork rehearsal and Sepolia. A change to documentation reopens nothing.

The release owner decides when to open deposits and which [relay services](#relay-services) to offer. Relay services have their own checks and do not hold back deposits. Continue to support holder exits independently of those decisions.

Formal verification does not gate launch. The [Lean model](../../formal-verification/hash-based/README.md) states its assumptions, and [#9](https://github.com/Polylog-Labs/seal-mono-repo/issues/9), [#10](https://github.com/Polylog-Labs/seal-mono-repo/issues/10), [#11](https://github.com/Polylog-Labs/seal-mono-repo/issues/11) and [#14](https://github.com/Polylog-Labs/seal-mono-repo/issues/14) track the open proof obligations.

## Deployment evidence

The [deployed release](https://github.com/Polylog-Labs/seal-mono-repo/commit/4a4b590191cab4983f159ade130e464811d39dc5) differs from the revision that passed the first three gates only in this document. The build and launch freeze checks passed again on the deployed revision.

### Funded Sepolia wallet run

Five wallets exercised ETH deposits, a private payment, [batch settlement](https://sepolia.etherscan.io/tx/0xcad3821027794bd740ce7fbc62f5d5cb63274dc630b53c0cc0f45bd59daef0f7) and withdrawals. The settlement paid seven slots and skipped one already spent directly. A restored account exited with relay access blocked. Two independent providers confirmed 28 receipts through finalized block 12,417,000.

The running service matched the installed executable. The service, CLI, prover and key were in place before the first funded transaction. The root key matched the release fixture. Two full `just check-sepolia-release` runs matched the release, 51 deployment receipts, the hosted wallet and five prover files at finalized blocks 12,430,863 and 12,430,893. The funded exercise covered ETH. [Issue #54](https://github.com/Polylog-Labs/seal-mono-repo/issues/54) tracks broader route and service recovery work.

### Finalized deployment checks

Each candidate check used two independent providers before registration and again after activation. The checks used public creation receipts to reconstruct the candidate and Safe files. The manager, ordered calls, Safe transaction hash and registered positions matched the executed batch on each chain.

| Chain | Candidate check | Before | Safe execution | After | Positions |
| --- | --- | ---: | ---: | ---: | ---: |
| Ethereum (1) | `just check-ethereum-candidate` | 26,729,221 | [26,729,336](https://etherscan.io/tx/0x176a13bee277fa922145b218039c5690e500cacc85717223b53e63e8fd809fe8) | 26,729,349 | 12 |
| Base (8453) | `just check-base-candidate` | 76,367,161 | [76,379,492](https://basescan.org/tx/0x3926214ec5db52f9fd1318ef5fa19275165f49661b0d79346a8ac912e2ba720a) | 76,380,561 | 7 |

### Small deposits on local forks

At Ethereum block 26,729,892 and Base block 76,415,169, the idle positions returned the full 0.0001 ETH and 1 USDC in separate deposit and withdrawal tests. The Aave positions returned 1 wei and 0.000002 USDC less respectively, matching their redemption previews.

Chromium and WebKit each completed the idle ETH round trip on both forks with the mainnet wallet builds. The holder paid gas and the relay fee was zero. These tests used simulated funds. They do not measure live gas costs or qualify a public relayer.

## Limited wallet test with real funds

The release owner can test the deployed pools locally without publishing the site or starting a relayer. Use the [launch gates](#launch-gates) for the selected wallet revision. On a clean checkout with [Node.js](../../config/node-version), Make and just 1.59.0, run one command from the repository root.

| Network | Command | Chain ID | Local address |
| --- | --- | --- | --- |
| Base | `make wallet-base` | 8453 | `http://127.0.0.1:48153` |
| Ethereum | `make wallet-ethereum` | 1 | `http://127.0.0.1:48101` |

Each command checks the deployment at finality and at the head before serving the wallet on this computer. It needs no deployer key or Safe signature. The two local addresses have separate browser storage. Keep the [recovery words and latest account file](../guides/RECOVERY.md) for each browser you use.

1. Confirm the selected network in SEAL and your connected wallet. Create or restore your account and check the recovery backup. Leave ETH for both transactions. The withdrawal alone used about 5.5 million gas on the forks. Review live fees before signing.
2. Choose **Shield → Wallet**. Under **Advanced → Shield into**, select **Idle**. Try 0.0001 ETH or 1 USDC. For USDC, also check the approval amount and spender. Never send a plain transfer to the pool.
3. Wait for the receipt and check the private balance. Choose **Unshield**, enter the full idle balance, select your own address and pay gas with **My wallet**. Direct submission publicly links the gas payer to the exit.
4. Check the payout, wallet balance after gas and remaining private balance before testing the other chain. If a transaction is unclear, keep your backup and check the receipt before retrying. Stop the preview with Ctrl-C.

These are suggested test amounts. The contracts impose no test cap. This exercise covers wallet-paid deposits and exits. It leaves swaps, borrowing, yield and relayed transactions for separate tests.

## Release candidate

Follow the [0.5.0-rc-0 rollout plan](#pool-rollout) for Sepolia, Ethereum and Base.

The default prover in `0.4.0-default` uses 16 slots, 22 root queries and 24 bits of query grinding. All occupancies use the same key, including batches with only four or eight real slots. The eight-slot Rust fixture is a separate reference.

Run `just check-ethereum-build` on the candidate. It regenerates the verifier from the committed key, checks the prover, proof prefix and gas catalog, and checks all creation hashes and size limits against the Ethereum profile. Save the report with the full commit ID. This local check needs no RPC or signer.

Run `just check-launch-freeze`. The `0.5.0-rc-0` source baseline is `47409fc1edd9beff9ca4d50a4cc755ee4c796a6e`. It covers the contracts, prover, verifier key and selected SDK sources. The comparison runs locally without an RPC or Safe address.

Keep the [deployment handoff](../../scripts/deploy/HANDOFF.md) pinned to `4a4b590191cab4983f159ade130e464811d39dc5` for Ethereum and Base. The deployment commit determines each plan digest and the default run directories. Use that same release for deployment, recovery, verification and finalization.

The first comparison covers settlement order in the pool, adapters, deposit addresses and margin contracts.
The second covers public payment of a payee’s deferred ETH, deposit address recovery and the order of
rescue checks, nonce updates and payouts. It also includes the tree and membership path changes in the
prover, new browser builds, and the wallet’s note recovery and sync changes.

The third comparison changes frozen inputs only in the optional margin extension and its SDK.
It covers Aave eMode on the first opening, the initial closing fee, the USDC sponsor and its
reviewed lint exceptions, the named relayer requirement, margin signing and sponsored openings.
The pool, its adapters, deposit addresses, prover and vendored crates are unchanged in the third
comparison.

The fourth comparison changes frozen inputs only in the wallet SDK’s `stark` sources. It covers
the refusal to prove with a relay fee above the reviewed one, collecting each payment of a repeated
commitment by its own note, payments to the account’s own address, the network check before each
wallet transaction, the payments left out of a full saved account, late memo discovery, the pool
history cache and deposits swept on another network. The contracts, prover, vendored crates,
deployment profiles, lockfile and toolchain file are unchanged in the fourth comparison. The
Solidity verifier sources and the sixteen-slot verifier key are unchanged across all four
comparisons.

The fifth comparison changes the native verifiers and browser prover so that they hash FRI
leaves as the Solidity verifiers do. It also changes the optional margin extension and its SDK.
Margin accounts count supplied collateral, track debt using Aave’s borrowing flags and let the
controller stop counting other assets. On the first pool-funded opening, the adapter stops
counting collateral excluded by the signed isolated eMode. The wallet now adds its usual gas
allowance when closing a pool-funded position. The core pool, Solidity verifiers, sixteen-slot
verifier key, deployment profiles, vendored crates, lockfile and toolchain file are unchanged
in this comparison.

The sixth comparison moves the source baseline to `47409fc1e`. All frozen inputs match
`eacf8f917` and the deployment commit `4a4b59019`. The changes cover deployment tooling,
tests and documentation. The existing gate records are unchanged.

```sh
just compare-release-sources b6aec9711fde5018591da07ab9a03bfc5bb0cc78 1f3eb41488a1ffb8da2b2886ee162d8fb7fe7c1a
just compare-release-sources 1f3eb41488a1ffb8da2b2886ee162d8fb7fe7c1a 1216705291e76f9ad895169474de90919898f280
just compare-release-sources 1216705291e76f9ad895169474de90919898f280 56af5ea79c466fd70a8536d0904c40aa0626b4cc
just compare-release-sources 56af5ea79c466fd70a8536d0904c40aa0626b4cc 0d995f1f61643faf4013aa57eb0d2f8b35730677
just compare-release-sources 0d995f1f61643faf4013aa57eb0d2f8b35730677 eacf8f917a66eb91f1ac75f92df9668192ddecef
just compare-release-sources eacf8f917a66eb91f1ac75f92df9668192ddecef 47409fc1edd9beff9ca4d50a4cc755ee4c796a6e
```

If the check reports changes, compare the pinned commit with the proposed release using `just compare-release-sources "$reviewed" "$candidate"`. Review the changes before updating the pin. A matching source tree leaves the gate records above unchanged. Use the matching binaries and key on [Sepolia](SEPOLIA_SANDBOX.md).

The freeze also covers both deployment profiles, `config/npm/package-lock.json` and `config/production-toolchain.json`. The profiles hold the creation pins, accounts and constructor inputs. The lockfile selects the OpenZeppelin sources that the build copies, and the toolchain file pins the compiler and its settings. The deployment and release scripts stay outside the freeze.

## V1 asset target

The [Ethereum profile](../../seal-pool/packages/contracts/deployments/profiles/ethereum.json) and [listing generator](../../scripts/lib/ethereum-listings.ts) produce twelve positions. ETH, USDC, USDT, wstETH and EURC each have idle and Aave positions. WETH and WBTC have idle positions. The ETH lending position uses the WETH reserve. A second Aave registration for WETH would share the same reserve. The pool excludes it.

Regenerate the launch file and Safe hash for all twelve positions. Discard approvals for earlier lists. Verify the [custody and issuer risks](../../seal-pool/packages/contracts/deployments/LISTING.md) for each mode. Check the EURC/USD fee feed separately from the dollar stablecoins. No EURC swap pair is enabled by this profile. Keep XAUt deferred for separate qualification. Rehearse each enabled route, including a restored account withdrawing without the relayer.

## Deploy with deposits closed

Deploy and finalize the Ethereum core before [Glamsterdam](https://ethereum.org/roadmap/glamsterdam/) activates, and the margin extension too if it is wanted on Ethereum. Under [EIP-8037](https://eips.ethereum.org/EIPS/eip-8037) state pricing, `TransactVerifierP100T` needs about 63.8 million gas and `ConsolidateVerifierP100T` about 63.0 million, as the [Sepolia receipts](../../config/sepolia/deployment-receipts.json) show. Both exceed the 60 million Ethereum block gas limit, and EIP-8037 requires a transaction's gas limit to fit within the block gas limit less the state gas already used in the block. The driver's 16,777,216 transaction cap would also refuse ten of the 18 creations. Preflight therefore refuses to start a run once the chain's headers carry Amsterdam fields. A run that is still open at the fork is not refused, but it stops at the first creation that no longer fits, and its journal refuses a changed plan. A creation signed before the fork and included after it can run out of gas and revert. Base's block gas limit is 40 million, so a Base upgrade that adopts EIP-8037 would block the same creations there.

Use the [pinned deployment accounts](MULTISIGS.md) for Ethereum and Base. The live signer must match `authorities.deployer` and the constructor receives `authorities.poolManager`. The shared deployer verifies the Safe before sending the first transaction, reads back `POOL_MANAGER()` after creating the pool and leaves every position unlisted. Record the pool address, deployment block, runtime hash and manager readback in the release manifest.

Build the reviewed checkout with `just build-contracts`. Set `ETHEREUM_MAINNET_RPC` to the endpoint being rehearsed and run `node --experimental-strip-types scripts/deploy/ethereum.ts`. A live preflight needs a private endpoint, because the public endpoint in the profile rate-limits its reads. Preflight checks the Keccak-256 hash of each of the 18 selected creation bytecodes against the Ethereum profile before reading the Safe and external dependencies. The SHA-256 plan identifier binds the Git commit and release profile, including those hashes. The driver uses the verified artifacts for deployment. A changed compiler build requires a new rehearsal and reviewed pins. For a loopback Anvil fork, use chain ID 1, add `--fork --budget <total-ETH> --max-gwei <per-gas-cap> --directory <private-run>`, and repeat the same command to resume. The driver uses Python 3 and the operating system’s advisory lock on the private run directory. An interrupted process releases that lock automatically. Every deployment step writes its signed transaction before submission. A resume rechecks receipts, creation addresses, calldata, and remaining gas budget.

For a separately authorized live deployment, the release owner supplies the deployment signer through `SEAL_DEPLOYER_PRIVATE_KEY`, uses `--broadcast` in place of `--fork`, and passes the reviewed `--plan-sha256`. The signed fee cap defaults to strictly below 0.3 gwei including the tip. Use `--max-gwei` for an explicit limit. The Safe remains the pool manager. Keep the full unsigned `safe-launch.json` from the inactive deployment for the owners. Reruns preserve the original batch. A partial activation stops verification.

Use `just test-production-deployment ethereum` to exercise this driver on a local fork. The [deployment guide](../../scripts/deploy/README.md) covers Base, fee limits and recovery after interruption.

For an example of a resumed run, see the [deployment and activation receipts](evidence/ethereum-deploy-resume-fork.json).

## Independently check the deployment before opening deposits

Use the original `deployment-candidate.json` from the inactive deployment. It contains the
public creation records. Keep the signing journal private. Review the deployment commit,
profile, plan digest, deployer, expected pool and Safe owners through an independent channel.
Use two HTTPS archive nodes operated independently. Set `ETHEREUM_MAINNET_RPC` and
`ETHEREUM_SECONDARY_RPC` in the environment. Different hostnames alone do not guarantee
independence.

```sh
just check-ethereum-candidate --candidate "$run/deployment-candidate.json" \
  --launch "$run/safe-launch.json" > "$run/before.json"
```

Keep the reports in the run directory. A report left in the checkout stops the next
`--broadcast`, which requires a clean checkout.
Wait for all creations to finalize first. Compare the result, including the Safe owners and
threshold, with the approvals before signing. This checks the same finalized block on both
nodes. It reconstructs each signed deployment transaction and checks its code prefix,
constructor parameters, CREATE address, receipt, block inclusion and runtime. It also
checks the three constructor children, verifier wiring, external code and implementation
pins, Safe policy, initial fee and absence of registrations. Stop if any check fails or
the proposed calls differ from the approved token and mode list.

Keep the original `safe-launch.json` from the inactive deployment. With `--launch`,
the check regenerates that exact file and independently encodes the full listing
sequence. It pins the Safe 1.5.0 MultiSendCallOnly code, reads the Safe nonce and
compares a local EIP-712 hash with the Safe's `getTransactionHash` result. This covers
the rehearsed atomic batch with no Safe reimbursement and zero gas fields.

Before approving, compare `launch.safeTxHash` and `launch.nonce` with the transaction
presented to each signer. Inspect the calls too. A different helper, another nonce,
a partial list or different gas settings require a new review. Resolve competing
Safe requests first. A finalized block can lag the current Safe nonce. These checks
cannot see pending approvals or reserve a nonce.

After the Safe executes and the activation finalizes, use the **same** candidate and
launch files and the nonce from the reviewed report.

```sh
nonce=$(jq -er '.launch.nonce' "$run/before.json")
just check-ethereum-candidate --candidate "$run/deployment-candidate.json" \
  --activated --launch "$run/safe-launch.json" --nonce "$nonce" > "$run/after.json"
jq -se '.[0].candidateSha256 == .[1].candidateSha256 and
  .[0].launch.safeTxHash == .[1].launch.safeTxHash and
  .[0].launch.fileSha256 == .[1].launch.fileSha256 and
  .[1].launch.execution != null' "$run/before.json" "$run/after.json"
```

This requires the complete registration set, matching pool events and receipts, and the
cached aToken addresses in the selected profile. A partial activation passes neither
phase. With the launch file, the registrations must occur in order in one
successful transaction in a canonical block, and its receipt must have the Safe's
success event for the reviewed hash. That hash fixes the chain, calls, nonce and
payment fields. The transaction can reach the Safe directly or through another
contract, such as an owner's contract wallet or a relay. It can be of any type,
including a legacy transaction without a chain ID or, on Base, a deposit from
Ethereum. The check reads its receipt, block and logs, so it does not compare the
outer transaction's target, value, calldata, signature or chain ID. Record the outer
transaction hash (`launch.execution`) separately from the Safe hash. The Safe
checks signatures. This report does not establish who operated a signing device.

Omitting `--launch` checks the deployment and listing state alone. Keep the reports
with the approved calls. Use `--block NUMBER` to repeat a past observation at a particular finalized block.
A historical check cannot confirm the latest state. The report records the chain
observations. Separately review the Safe transaction contents, candidate build and
deployment signer. The command never opens a signing key or sends a transaction.

For a local chain-1 Anvil fork, point `ETHEREUM_MAINNET_RPC` at its loopback URL and add
`--rehearsal`. This checks only the local head with one provider and disallows
`--block`. It records the fork origin and marks the result unfinalized. Keep these
reports separate from live evidence.

## Opening deposits

Use the reviewed `safe-launch.json` from the inactive deployment for the full launch.
To reproduce the unsigned file separately from a configuration containing a `sealPool`
record, set `ETHEREUM_MAINNET_RPC` to the Ethereum read RPC or use the profile's public
endpoint. Compare the files while every position is still inactive.

```sh
node --experimental-strip-types scripts/deploy/ethereum-listings.ts --deployment "$reviewed_config" > "$run/launch-positions.json"
cmp "$run/safe-launch.json" "$run/launch-positions.json"
```

After the release owner approves activation, import the verified file into the configured Safe. Compare the chain, pool address and each token and mode against the approved Ethereum profile and asset target. The zero address registers native ETH. Expect its idle and Aave positions and one idle WETH position. The Safe signers authorize the batch, and deposits open when it executes. Record the Safe transaction hash, execution receipt and each `PositionRegistered` event in the release manifest.

The owner who executes the batch should not sign it beforehand. Their execution then supplies the last approval, so nobody else can submit the batch with the collected signatures. Send the execution through a private RPC, so that it does not wait in the public mempool.

Use `just test-seal-fork` to rehearse activation with simulated owner approvals on a local chain-1 fork. Keep the resulting `.local/seal-pool-fork/deployment.json` with the fork evidence.

## Finalize and publish

After activation, run `node --experimental-strip-types scripts/deploy/ethereum.ts --finalize --directory <private-run> --site <public-site.json> --nonce "$nonce"`. The reviewed site file names the public `rpcUrl` and `relayerUrl`. Finalization checks each launch position, deployment receipt, current runtime pin, manager and zero initial intent fee. It writes `mainnet-config.json`, `relayer-pins.json`, and `deployment-receipts.json`. A fork catalog is marked as a fork. Review the three public records before promoting them. Keep the private deployment journal in its original directory for receipt reconciliation.

If a pinned external contract changes after activation, for example in an Aave Pool upgrade, finalization stops with "External dependency mismatch". Review the change, then add `--block N` with a finalized block after the activation receipt and before the change. Finalization still checks the manager Safe at the finalized head: its modules, guards, owners and threshold must meet the policy, or it stops with "Pool manager Safe failed verification". Leave the profile unchanged. The plan digest covers it, so after any edit, finalization, the candidate check and the wallet build refuse this run. If a pin changes during the deployment or before activation, the driver, `--verify` and the candidate check fail at any block after the change, and no block can serve for finalization. Do not activate that deployment. Review the change, update the pin in a reviewed commit, rehearse again and deploy a new run in a new directory.

Wait for the activation receipt to finalize before running `just build-mainnet`.
The hosted build checks the deployment commit and profile digest, the named
creation receipts and their inclusion in canonical blocks. Like the candidate
check, it verifies each of the 18 signed core creations: the deployer's signature
and nonce, the pinned initcode, the constructor inputs and the receipt. Records
that name a contract from another signer or other initcode fail, even when the
chain agrees with them. The wallet checkpoint
and scan start must match the pool creation. Runtime pins, verifier wiring,
listings, manager, reserve addresses and fee must match at both the finalized
block and the latest head. Keep both block numbers and hashes from the build
log. Repeat with an independent RPC before publishing. A local Anvil rehearsal
checks its fork anchor and latest state, since the activation is local.

## Relay services

Relay services are optional. A holder can always submit a withdrawal without them.

Before offering the direct relay or RFQ, [verify the installed binaries](../../scripts/release/README.md#verify-installed-executables) and rehearse a restart and a signing deadline with the [builder drills](MAINNET_REHEARSALS.md#exercise-the-maker-recovery-and-group-payments-on-a-separate-app-fork). Approve the [fees and high-gas behavior](COSTS.md#ethereum-launch-cost-scenarios).

Before offering batches, measure 4, 8 and 16 occupied slots on each launch host: peak memory, scratch space, proof time, inclusion and the remaining deadline margin. Rehearse a timeout, a retry and a skipped row, and compare fees, payouts, shares and nullifiers.

Record the active Ethereum fork, client versions and the next [announced activation](https://ethereum.org/roadmap/glamsterdam/) with the release decision. Rehearse settlement to both new and existing token balances. For each transaction keep the estimate at the parent block, signed gas limit and receipt. A low final charge can still require a larger upfront allowance under [Amsterdam state pricing](https://eips.ethereum.org/EIPS/eip-8037).

The [relayer](../../intent-service-rs/src/batch/host.rs) permits up to 24 million gas for the final [Sepolia settlement](SEPOLIA_SANDBOX.md#batch-settlement) only. Ethereum still uses a 16,777,216 gas ceiling. Before a change of gas schedule, repeat the payout checks under the incoming rules on the intended submission route. If a payout no longer fits, stop offering the affected route early enough to finish outstanding batches. Keep holder withdrawals available.

## Rollback

For rollback, restore a verified wallet release against its matching pool. Drain writers before changing the relayer binary, preserve the encrypted journals and reconcile pending nonces and receipts before resuming. Preserve backup reads and existing generations during recovery. A site rollback cannot undo an on-chain deployment or an executed Safe transaction.

## Pool rollout

Use a single merged revision for each rehearsal and its deployment. Record the
commit, chain ID, origin height and hash, tool versions, prover manifest digest
and creation hashes with the results. Compare the [frozen sources](#release-candidate)
before moving the baseline. If another change lands, repeat the affected
checks from the [launch table](#launch-gates).

### Rehearse the candidate

1. Run `just check-launch-freeze`, `just check-ethereum-build`, `just test` and
   `just formally-verify`. Run `just test-contracts-release 26678783` with an
   Ethereum archive RPC in `ETH_RPC_URL`. Keep the receipt measurements with
   their matching sources and prover.
2. Run `just test-aave-forks both` and `just test-production-deployment` once
   with `ethereum` and once with `base`. Record the direct and batch Aave
   payouts, deferred ETH, retries, journal recovery and Safe activation results.
   Follow the [chain-1 rehearsals](MAINNET_REHEARSALS.md) for exits across all
   twelve positions, including a restored holder with the relayer offline.
3. Run `just test-sepolia-fork` followed by `just test-sepolia-amsterdam`.
   Repeat at the same origin with an independent provider as described in
   [Sepolia operations](SEPOLIA_SANDBOX.md#verify-the-default-prover).

### Replace the Sepolia pool

1. Preserve the prior deployment files, service revision, proof files and
   wallet for direct exits. Record the old pool, factory and pending credits.
   Notes, deferred ETH and funded deposit addresses stay with their original
   contracts. Stop accepting work on the old pool before switching services.
   Reconcile outstanding transactions and maker orders against that pool.
2. Follow the [deployment procedure](SEPOLIA_SANDBOX.md#deployment) on chain
   11155111. Check the public preflight, then the operator preflight. Use a
   fresh private directory for this deployment and reuse it on every retry.
   Verify swap liquidity and reserve funding. Compare the finalized receipts,
   runtime hashes, dependencies and all twelve positions on two providers.
3. Submit the three reviewed files in `config/sepolia` together in an address
   update PR. Exclude keys, signed journals and operator endpoints. Build the
   wallet with `just build-testnet`. Test service startup against the candidate
   files, preserving the executor identity and database. Check whether the
   installation overrides the repository deployment directory.
4. After the address PR merges, pull the merged revision on the VPS and restart
   the existing service with `make run`. Follow the [health checks](SEPOLIA_SANDBOX.md#switch-an-existing-sepolia-relayer).
   Check the commit, chain, pool, factory, signer and dispenser before promoting
   the wallet. Exercise funded deposits, a relayed transfer, a withdrawal and
   recovery with the release wallet. Save this evidence separately from forks.
5. If acceptance fails, stop new work, reconcile the new journal, restore the
   previous wallet and service together and keep both pools accessible for
   withdrawals. Never discard a journal or reset the database to switch pools.

### Ethereum and Base

The [deployment handoff](../../scripts/deploy/HANDOFF.md) lists the plan digests,
commands and ordered Safe calls for release `4a4b59019`.

Keep separate run directories, budgets, RPC pairs, manifests and Safe
transactions. The [deployment guide](../../scripts/deploy/README.md) covers
plan hashes, fee limits, signing and restart. Live deployment and Safe
activation are separate decisions for each chain.

| Network | Deployment plan | Activation and readback |
| --- | --- | --- |
| Ethereum (1) | Use the Ethereum profile and deploy with listings closed. Compare the deployer, manager, dependencies and creation hashes. | Verify all 12 positions with `just check-ethereum-candidate` before signing and after finalized activation. Follow the [Ethereum procedure](#opening-deposits). |
| Base (8453) | Use the Base profile, budget for L1 data fees and verify native USDC. Qualify a Base wallet and exit path separately from the Ethereum hosted build. | Check the 7 positions with `just check-base-candidate` before signing and after finalized activation. Follow the [Base procedure](../../scripts/deploy/README.md#verify-and-activate). |

For each chain compare the candidate, ordered calls, Safe nonce and transaction
hash against two finalized RPC views. Keep the original unsigned file and
nonce for the post-activation comparison. Regenerate approvals if the plan
changes. After finalization, compare the wallet, service pins and receipts
with the verified deployment before directing users to it.
