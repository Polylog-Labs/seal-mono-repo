# Ethereum mainnet deployment

This checkout supports a local mainnet fork through `just dev-fork`. The hosted production build requires a reviewed deployment. The development wallet fork uses its own chain ID, contract addresses and verifier configuration.

Run the [SDK and relayer suites on the recorded deployment](#exercise-the-finalized-pool-in-the-sdk-and-settlement-suites) before exercising the hosted wallet. Record the chain ID, pool, verifier and adapter addresses, runtime hashes, deployment block and settlement receipts before publishing a network configuration.

Repeat the [funded batch expiry rehearsal](COSTS.md#settlement-at-a-withdrawal-deadline) with the candidate and retain its receipts with the candidate SHA. Verify the uncertified revert, the four payouts at the deadline and the three payouts one second later. Record live inclusion and staging evidence separately.

## Recursive Ethereum candidate

The default prover in `0.4.0-default` uses 16 slots, 22 root queries and 24 bits of query grinding. All occupancies use the same key, including batches with only four or eight real slots. The eight-slot Rust fixture is a separate reference.

Run `just check-ethereum-build` on the candidate. It regenerates the verifier from the committed key, checks the prover, proof prefix and gas catalog, and checks all creation hashes and size limits against the Ethereum profile. Save the report with the full commit ID. This local check needs no RPC or signer.

Use the matching binaries and key with the [current Sepolia deployment](SEPOLIA_SANDBOX.md). The existing `just check-launch-freeze` still identifies the previously reviewed inputs. Compare the exact candidate with that revision using `just compare-release-sources` and record disposition of the differences with [#273](https://github.com/Polylog-Labs/seal-mono-repo/issues/273) before approving a new freeze. Tie the [recursive review](https://github.com/Polylog-Labs/seal-mono-repo/issues/270) to the exact key.

## Launch decision

The release owner decides when to open deposits and which relay services to offer. Continue to support holder exits independently of those decisions.

Record a named owner, candidate SHA, evidence link, decision and date per row in the [release record](https://github.com/Polylog-Labs/seal-mono-repo/issues/127). Mark deferred routes explicitly. Repeat the affected checks after any change to code, keys, binaries, configuration or operators.

| Scope | Evidence still needed | Decision owner |
| --- | --- | --- |
| Candidate and custody | Freeze the [signed release inputs](../../scripts/release/README.md) and CPU targets. Compare independent builds of the wallet, prover, CLI, intent service and batch prover. Review keys, deployed code, positions, authorities and unresolved findings on that exact candidate. | Release owner and independent reviewer |
| Deposits and exits | Complete the funded [Sepolia rehearsal](https://github.com/Polylog-Labs/seal-mono-repo/issues/54) through the wallet with at least five wallets. Keep receipts for every enabled custody route and a holder-paid exit with the relayer offline. Verify the chain-1 deployment before Safe activation. | Release owner and Safe signers |
| Direct relay and RFQ | [Verify installed binaries](../../scripts/release/README.md#verify-installed-executables), executor handover, recovery after restart and deadline handling. Measure private inclusion and builder fallback for the signed sizes actually sent. Approve operator coverage, [fees and high-gas behavior](COSTS.md#ethereum-launch-cost-scenarios). | Relayer operator and release owner |
| Batches | Measure 4, 8 and 16 occupied slots under ordinary load on each launch host. Record peak memory, scratch space, proof times, inclusion and remaining deadline margins. Rehearse a timeout, a retry and a skipped row. Compare fees, payouts, shares and nullifiers. | Relayer operator |
| Recovery | Restore with one archive operator unavailable. Confirm independent copies, quota, retention, erasure and a usable holder export. | Recovery operator |
| Incident response | Confirm the confidential contact and primary and backup responders. Demonstrate independent monitoring, alert delivery and recovery using the [incident runbook](INCIDENTS.md). Record the last verified release and rehearse recovery of the site, relayer and backup service. | Incident lead |

For rollback, restore a verified wallet release against its matching pool. Drain writers before changing the relayer binary, preserve the encrypted journals and reconcile pending nonces and receipts before resuming. Preserve backup reads and existing generations during recovery. A site rollback cannot undo an on-chain deployment or an executed Safe transaction.

### Check the gas schedule before enabling batches

Record the active Ethereum fork, client versions and the next [announced activation](https://ethereum.org/roadmap/glamsterdam/) with the release decision. Rehearse settlement to both new and existing token balances. For each transaction keep the estimate at the parent block, signed gas limit and receipt. A low final charge can still require a larger upfront allowance under [Amsterdam state pricing](https://eips.ethereum.org/EIPS/eip-8037).

The [relayer](../../intent-service-rs/src/batch/host.rs) permits up to 24 million gas for the final [Sepolia settlement](SEPOLIA_SANDBOX.md#batch-settlement) only. Ethereum still uses a 16,777,216 gas ceiling. Before a change of gas schedule, repeat the payout checks under the incoming rules on the intended submission route. If a payout no longer fits, stop offering the affected route early enough to finish outstanding batches. Keep holder withdrawals available.

## V1 asset target

The [Ethereum profile](../../seal-pool/packages/contracts/deployments/profiles/ethereum.json) and [listing generator](../../scripts/lib/ethereum-listings.ts) produce twelve positions. ETH, USDC, USDT, wstETH and EURC each have idle and Aave positions. WETH and WBTC have idle positions. The ETH lending position uses the WETH reserve. A second Aave registration for WETH would share the same reserve. The pool excludes it.

Regenerate the complete launch file and Safe hash. The previous seven-call and nine-call rehearsals do not cover the current list. Do not reuse their approvals. Verify the [custody and issuer risks](../../seal-pool/packages/contracts/deployments/LISTING.md) for each mode. Check the EURC/USD fee feed separately from the dollar stablecoins. No EURC swap pair is enabled by this profile. Keep XAUt deferred for separate qualification. Rehearse each enabled route, including a restored account withdrawing without the relayer.

## Independently check the deployment before opening deposits

Use the original `deployment-candidate.json` from the inactive deployment. It contains the
public creation records. Keep the signing journal private. Review the deployment commit,
profile, plan digest, deployer, expected pool and Safe owners through an independent channel.
Use two HTTPS archive nodes operated independently. Set `ETHEREUM_MAINNET_RPC` and
`ETHEREUM_SECONDARY_RPC` in the environment. Different hostnames alone do not guarantee
independence.

```sh
just check-ethereum-candidate --candidate "$run/deployment-candidate.json" \
  --launch "$run/safe-launch.json" > before.json
```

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
nonce=$(jq -er '.launch.nonce' before.json)
just check-ethereum-candidate --candidate "$run/deployment-candidate.json" \
  --activated --launch "$run/safe-launch.json" --nonce "$nonce" > after.json
jq -se '.[0].candidateSha256 == .[1].candidateSha256 and
  .[0].launch.safeTxHash == .[1].launch.safeTxHash and
  .[0].launch.fileSha256 == .[1].launch.fileSha256 and
  .[1].launch.execution != null' before.json after.json
```

This requires the complete registration set, matching pool events and receipts, and the
cached aToken addresses in the selected profile. A partial activation passes neither
phase. With the launch file, the registrations must occur in order in one signed
transaction to the Safe. The check compares its exact calls and payment fields
and requires the Safe's success event for the reviewed hash. Record the outer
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

Deploy the pool with the Ethereum profile's `authorities.poolManager`. The shared deployer verifies the Safe before sending the first transaction, reads back `POOL_MANAGER()` after creating the pool and leaves every position unlisted. Record the pool address, deployment block, runtime hash and manager readback in the release manifest.

Use the reviewed `safe-launch.json` from the inactive deployment for the full launch.
To reproduce the unsigned file separately from a configuration containing a `sealPool`
record, set `ETHEREUM_MAINNET_RPC` to the Ethereum read RPC or use the profile's public
endpoint. Compare the files while every position is still inactive.

```sh
node --experimental-strip-types scripts/deploy/ethereum-listings.ts --deployment "$reviewed_config" > launch-positions.json
cmp "$run/safe-launch.json" launch-positions.json
```

After the release owner approves activation, import the verified file into the configured Safe. Compare the chain, pool address and each token and mode against the approved Ethereum profile and asset target. A zero token address registers native ETH, which falls outside the V1 target. The Safe signers authorize the batch, and deposits open when it executes. Record the Safe transaction hash, execution receipt and each `PositionRegistered` event in the release manifest.

`just test-seal-fork` rehearses the deployment and Safe activation on a local chain-1 fork. The rehearsal at Ethereum block 26,607,324 exercised seven listings with simulated owner approvals. Replay it with `just test-seal-fork --block 26607324` using an RPC with state at that block. The test writes its results to `.local/seal-pool-fork/deployment.json`. [Fork listing receipt and deposit transactions](evidence/ethereum-pool-activation-fork.json).

## Candidate manifest

The [Poseidon1 freeze and Sepolia rehearsal](evidence/SEPOLIA_POSEIDON1.md) cover the 20-query configuration. The table below records the previous deployment.

The [Sepolia staging check](evidence/SEPOLIA_RUNTIME_AUDIT.md) compared chain 11155111 at finalized block 12,322,192. All 37 deployment and setup receipts, 34 runtime pins, 44 getters and 18 creation pins matched. The hosted wallet configuration and all five prover files matched. Both relayer endpoints recovered after the 10:44 UTC outage. The 12:17 UTC check failed because health reported `c6644c9` while the checker ran from `8e32236`. Verify the installed executable and repeat `just check-sepolia-release` on the frozen release. Chain-1 deployment and approvals remain pending.

| Contract | Sepolia address | Runtime evidence |
| --- | --- | --- |
| SepoliaAaveV3 | `0xA10eBA9A7E2eB4Bd454617FEeE9857888891Fb18` | Compiled runtime and pin matched |
| SepoliaAToken USDC | `0x777C37566E7DfaBCe01a4D69ce50eb5565d82635` | Compiled runtime and pin matched |
| SepoliaAToken USDT | `0x10129773CEC8871Bec6180433F67c7bAD803E3c3` | Compiled runtime and pin matched |
| SepoliaAToken DAI | `0x387e42e4AFf4e008Fa7D6233c320b42BbE017F48` | Compiled runtime and pin matched |
| SepoliaAToken WBTC | `0x291BC6a971535DfacA16FFf261C3a086A4F7A661` | Compiled runtime and pin matched |
| Poseidon1KB16 | `0x5b3d19183AEA7d6E5843f15c69FA817EEC54EF61` | Compiled runtime and pin matched |
| TransactP100TData | `0xa99e3C98128687fEf85b0Cc4636a8C75B20F770B` | Compiled runtime and pin matched |
| TransactVerifierP100T | `0x390BE24Ca4DC115E805eB6b399a3a73Ec7557041` | Compiled runtime and pin matched |
| TransactConstraintsP100T | `0xC1439366fDaC3bd062310dC2D189ae5D62EAd9E8` | Compiled runtime and pin matched |
| ConsolidateP100TData | `0xD244Eb6160694cCc7589AD875502B7991863287a` | Compiled runtime and pin matched |
| ConsolidateVerifierP100T | `0xB73042B36D5892e2d92120c6340D5AEC51c437E7` | Compiled runtime and pin matched |
| ConsolidateConstraintsP100T | `0x145435Bf78A2544179Dc891AAf33187c7805bdE2` | Compiled runtime and pin matched |
| RootTransact16P100Data0 | `0x995CaeC70e76c700094ce454965D2C4E0499b8af` | Compiled runtime and pin matched |
| RootTransact16P100Data1 | `0x50267c9e8eF735C582884A0cBb3fB36dECfdd614` | Compiled runtime and pin matched |
| RootTransact16P100Data2 | `0x9a5BE72C56c69FcbbD2d6a6aDcAf5F107B419a87` | Compiled runtime and pin matched |
| RootVerifierTransact16P100 | `0xF0094943c23db4f8c9ab236bc3b061CfFe3C3ADD` | Compiled runtime and pin matched |
| BatchSettlement | `0xCcB7D6873307f22f877D55051D8702185d7aD9Dd` | Compiled runtime and pin matched |
| SealPool | `0x0B81B27C1F6Be9e38e3c26a1704733a8605525d3` | Compiled runtime and pin matched |
| IntentAdapter | `0x94f783B3f52f0061f80261EA22e10F72e6Ed427A` | Compiled runtime and pin matched |
| RfqAdapter | `0x6CB08b1073CabEBFfE12304979f18526a064e846` | Compiled runtime and pin matched |
| DepositAdapter | `0xdEaBFF0ad37F3d55458A6521fC5acF9EB6198276` | Compiled runtime and pin matched |
| CallAdapter | `0x9Fb97Cbbb8EF040e31B318B7Cf3d056C682C8Fe3` | Compiled runtime and pin matched |
| ConvertAdapter | `0xF88f5b2e38c21D0D5163254e75D17eD250E6D28A` | Compiled runtime and pin matched |
| SealRouteSolver | `0x8545fb30d6994286Dd2bBD67A6597bf28deE9E8F` | Compiled runtime and pin matched |
| SealDepositAddressFactory | `0x9A9241028Eb952769e9C7e1c1875e9859437f9C8` | Compiled runtime and pin matched |
| SealDepositAddress | `0x9CbdE22Cc995E8Af0A93f90073807bdC03BB2acE` | Compiled runtime and pin matched |
| RfqCalldata | `0xe78f4BA52b8E9787914628FA658204fd4325dE50` | Compiled runtime and pin matched |
| Swap router | `0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E` | External runtime pin matched |
| Swap quoter | `0xEd1f6473345F45b75F8179591dd5bA1888cf2FB3` | External runtime pin matched |
| Mock market router | `0x3e349b5A0995fC94C6f770c84cAdB5cAe21e237a` | External runtime pin matched |
| Mock market quoter | `0xbAb3De14F82FB115981C906cB86362Aa9e46B172` | External runtime pin matched |
| Extra allowed target 1 | `0x1B0Ef476b5aCD5ec4635228A7d7967961a0e3F33` | External runtime pin matched |
| Extra allowed target 2 | `0x3852DaD5e08a355dF96c6ebD67a3Ce005203540C` | External runtime pin matched |
| Extra allowed target 3 | `0xb7a68DA0A884E7cA82237EA370f529313e1b9B48` | External runtime pin matched |

| Artifact | Target | Expected hash source | Staging | Mainnet |
| --- | --- | --- | --- | --- |
| `pkg-threads/seal_wasm.js` | Browser WASM package | [Prover manifest](../../releases/prover/seal-wasm/manifest.json) SHA-256 | Candidate and hosted files matched | Served files missing evidence |
| `pkg-threads/seal_wasm_bg.wasm` | Browser WASM package | [Prover manifest](../../releases/prover/seal-wasm/manifest.json) SHA-256 | Candidate and hosted files matched | Served files missing evidence |
| `pkg-threads/snippets/wasm-bindgen-rayon-38edf6e439f6d70d/src/workerHelpers.js` | Browser WASM package | [Prover manifest](../../releases/prover/seal-wasm/manifest.json) SHA-256 | Candidate and hosted files matched | Served files missing evidence |
| `pkg/seal_wasm.js` | Browser WASM package | [Prover manifest](../../releases/prover/seal-wasm/manifest.json) SHA-256 | Candidate and hosted files matched | Served files missing evidence |
| `pkg/seal_wasm_bg.wasm` | Browser WASM package | [Prover manifest](../../releases/prover/seal-wasm/manifest.json) SHA-256 | Candidate and hosted files matched | Served files missing evidence |
| Hosted web bundle and proof workers | Sepolia / mainnet web build | SHA-256 of emitted assets from the candidate build | Missing evidence | Missing evidence |
| `seal-intent-service` | Native relayer host, locked release build per [setup](../../intent-service-rs/SETUP.md) | Candidate and installed executable SHA-256 | Missing evidence | Missing evidence |
| `seal` | Native CLI installed alongside relayer when present, per [launcher](../../intent-service-rs/run.sh) | Candidate and installed executable SHA-256 | Missing evidence | Missing evidence |
| `seal-stark` | Native batch checker and prover for relayer settlement | Candidate and configured executable SHA-256 | Missing evidence | Missing evidence |
| `root16.key` | Sixteen-slot aggregation key | RC1 fixture SHA-256 `2075d140297262e3a91f3087c68ba8fbdd9b81089a857e382a53201ea521bb00` | RC0 uses `d02c4f8abedbe7cdde22bedc8b9ad964a42c8ba6ffee5e9afc41e1d947291236` | Check the installed key and linked verifier against RC1 |

Use `just test-release-prover` on the frozen commit to verify the five shipped prover files and their source manifest. The command uses the pinned single-threaded package to generate fresh transfer and consolidation proofs, checks the transfer’s batch slot with the native relayer admission checker, and verifies both proofs with the compiled Solidity verifiers. The browser rehearsal exercises the threaded package separately.

### Open formal-verification assumptions

Formal verification does not gate launch. The release owner has yet to record a
disposition for these open proof obligations.

| Issue | Open obligation on this candidate |
| --- | --- |
| [#14](https://github.com/Polylog-Labs/seal-mono-repo/issues/14) | Production AIR evaluation and compiled verifier refinement, including the remaining transcript and FRI execution paths. #626 covers the packed Yul decoder under its stated premises. |
| [#9](https://github.com/Polylog-Labs/seal-mono-repo/issues/9) | Whole-tree extraction and adaptive Fiat–Shamir reduction with shared refills, grinding and recursive composition. The interactive accounting does not establish a concrete forgery bound for the deployed tree. |
| [#10](https://github.com/Polylog-Labs/seal-mono-repo/issues/10) | The [Lean model](../../formal-verification/hash-based/README.md) proves all eleven custody goals, direct idle and Aave exits under the [listed conditions](../../formal-verification/hash-based/README.md#conditions-for-a-direct-exit) and equivalence of the incremental tree algorithm. Relate the deployed pool and enabled adapters to these transitions, including verifier acceptance, storage layout, hashing, rollback and payout effects. |
| [#11](https://github.com/Polylog-Labs/seal-mono-repo/issues/11) | ChaCha12 advantage and joint simulation of salted commitments, adaptive challenges and openings under implemented randomness, including repeated proofs and aggregation. |

Run `just formally-verify-stark-arklib` on the candidate to replay the four direct proof fixtures and the 16-slot settlement fixture. For settlement, the replay derives the statement from all 1,216 public slot values and reconstructs the transcript using the generated key’s domain separators. It checks the Rust prover’s challenges and rebuilds all 22 query words in both the input and FRI claim heads. The model proves that the two copies use the same indices and that successful duplicate scans give consistent rows. From `formal-verification/hash-based/arklib`, run `lake env lean ../evidence/RootOpeningAxioms.lean` to inspect the assumptions for the split and inline results. These results still require a link to the compiled verifier's memory operations. The full verifier refinement remains open in [#14](https://github.com/Polylog-Labs/seal-mono-repo/issues/14).

### Resumable Ethereum deployment

Build the reviewed checkout with `just build-contracts`. Set `ETHEREUM_MAINNET_RPC` to the endpoint being rehearsed and run `node --experimental-strip-types scripts/deploy/ethereum.ts`. Preflight checks the Keccak-256 hash of each of the 18 selected creation bytecodes against the Ethereum profile before reading the Safe and external dependencies. The SHA-256 plan identifier binds the Git commit and release profile, including those hashes. The driver uses the verified artifacts for deployment. A changed compiler build requires a new rehearsal and reviewed pins. For a loopback Anvil fork, use chain ID 1, add `--fork --budget <total-ETH> --max-gwei <per-gas-cap> --directory <private-run>`, and repeat the same command to resume. The driver uses Python 3 and the operating system’s advisory lock on the private run directory. An interrupted process releases that lock automatically. Every deployment step writes its signed transaction before submission. A resume rechecks receipts, creation addresses, calldata, and remaining gas budget.

For a separately authorized live deployment, the release owner supplies the deployment signer through `SEAL_DEPLOYER_PRIVATE_KEY`, uses `--broadcast` in place of `--fork`, and passes the reviewed `--plan-sha256`. The Safe remains the pool manager. Provide its owners the unsigned `safe-launch.json` from the run directory. A rerun exports only the remaining registrations.

After activation, run `node --experimental-strip-types scripts/deploy/ethereum.ts --finalize --directory <private-run> --site <public-site.json>`. The reviewed site file names the public `rpcUrl` and `relayerUrl`. Finalization checks each launch position, deployment receipt, current runtime pin, manager and zero initial intent fee. It writes `mainnet-config.json`, `relayer-pins.json`, and `deployment-receipts.json`. A fork catalog is marked as a fork. Review the three public records before promoting them. Keep the private deployment journal in its original directory for receipt reconciliation.

Wait for the activation receipt to finalize before running `just build-mainnet`.
The hosted build checks the deployment commit and profile digest, the named
creation receipts and their inclusion in canonical blocks. The wallet checkpoint
and scan start must match the pool creation. Runtime pins, verifier wiring,
listings, manager, reserve addresses and fee must match at both the finalized
block and the latest head. Keep both block numbers and hashes from the build
log. Repeat with an independent RPC before publishing. A local Anvil rehearsal
checks its fork anchor and latest state, since the activation is local.

The [fork deployment record](evidence/ethereum-deploy-resume-fork.json) includes the deployment and Safe activation receipts from the resumed run.

#### Record one unsigned Ethereum fork manifest

After fork finalization, build from the same clean commit while the local node is running. Keep the private run directory outside the wallet output. Build the three release executables first and use the target triple from the builder.

```bash
target=$(rustc -vV | awk '/^host: / {print $2}')
fork_args=(
  --fork-evidence
  --binary "seal:$target=seal-cli/target/release/seal"
  --binary "seal-intent-service:$target=intent-service-rs/target/release/seal-intent-service"
  --binary "seal-stark:$target=crates/target/release/seal-stark"
)
just build-web --target mainnet --rehearsal "$run" "${fork_args[@]}"
```

Save `$run/fork-manifest.json` beside the candidate's test results. Check the commit and source tree, origin block, deployment checkpoint, verification block, contract addresses and runtime hashes. Compare the manager, all twelve launch positions and fill fee to the approved launch plan. The manifest binds the verified records to the served wallet configuration, hashes every site file, checks the pinned prover and records the batch root key. Each supplied binary gets a target, size and SHA-256. Resolve every entry in `missingBinaries` and compare these hashes with an independent builder. The names and targets come from the operator.

The fork report has its own format. The release signer rejects it. Keep live chain comparisons and approvals separate. Only copy the report and reviewed evidence out of the private directory. Keep the signed transaction journal private.

#### Exercise the finalized pool in the SDK and settlement suites

Run these commands immediately after building the fork manifest. Keep the chain-ID-1 Anvil node at the manifest’s verification block. Start the operator and the hosted wallet tests afterwards. The rehearsal needs an Ethereum RPC that serves the original fork block. Set `ETHEREUM_MAINNET_RPC` if the profile’s public RPC cannot serve that block.

```sh
just test-stark-sdk --rehearsal "$run"
just test-relayer-fork --rehearsal "$run" --direct-expiry
just test-relayer-fork --rehearsal "$run"
```

The relayer suite checks the checkout, service and batch prover against the fork manifest before it starts. It uses the release paths above. If the two executables are in one directory, add `--binaries "$dir"` to both relayer commands. Keep the files in place for the entire run.

Each suite reads a snapshot from the loopback node and loads it into an independent Anvil process on chain 31337. The suite checks the Ethereum origin, activation block hash, runtime pins and registrations before funding test accounts. The relayer suite mines ten local blocks to populate Anvil’s fee history, then starts a release build of the relayer. Save each log with the manifest. Check the printed deployment commit, manifest digest and pool address.

The [SDK suite](../../scripts/tests/integration/stark-sdk-fork.ts) records a `POSITION_EXIT` line for each listed position. Its [withdrawal check](../../scripts/tests/support/holder-withdrawal.ts) compares the 76 public values with the call, events, wallet scope and pool reads. Across the two blocks around each exit, it checks root registration, both spent nullifiers, the three appended outputs, the share burn, the recipient’s asset balance and the sender’s gas cost. Compare `manifestSha256` on the exits and the partial ETH withdrawal (`DIRECT_WITHDRAW`) with the fork report. See the [model comparison](../../formal-verification/hash-based/evidence/DIRECT_WITHDRAW.md) for the scope of this evidence.

Ethereum lists Aave USDC and both ETH modes, so the suite converts ETH between modes. The [settlement suite](../../scripts/tests/integration/relayer-seal-fork.ts) checks the signing cutoff separately from the full payment, recovery and batch run. Keep the `DIRECT_EXPIRY` and `BATCH_SETTLEMENT` records with the exits and check their `manifestSha256` against the fork report. Its batch case uses local test subsidies. The hosted runs below exercise the chain-ID-1 signature domain with a fresh operator.

Without `--rehearsal` each suite deploys a development fixture. Keep those results separate. Never publish the private run directory or node snapshots.

#### Exercise the maker, recovery and group payments on a separate app fork

Set `dir` to the directory containing the reviewed `seal`, `seal-intent-service` and `seal-stark` executables. Each command deploys a fresh local fixture. Compare the commit and SHA-256 values on the `APP_BINARIES` line with the release record. The launcher rechecks all three binaries, the batch root key and both browser prover modules when the test finishes. Without `--binaries`, it compiles the CLI in release mode and the relayer in debug mode.

```sh
just full-e2e-test --binaries "$dir" --builder-fallback
just full-e2e-test --binaries "$dir" --builder-restart
just full-e2e-test --binaries "$dir" --builder-expiry
just full-e2e-test --binaries "$dir" --restore-db --failover-rpc hash-based-core.spec.ts hash-based-deposit.spec.ts
just full-e2e-test --binaries "$dir" hash-based-batch.spec.ts --grep "a group of four payments"
```

Check that the group payment test ran to settlement. A skipped test leaves this check open. Allow at least 6 GB of free space for the batch prover. Save `.local/app-ui-e2e/rfq-builder.json` after each builder drill, before starting the next one. Check that the retry after restart settled both payments once and that expiry instead left both inventories intact and repaired the unused nonce. Measure inclusion with the selected public network operators separately.

#### Record the exact Solidity and cryptography candidate

Use one clean checkout for the review and deployment. Run `just install`,
`just check-ethereum-build`, `just build-contracts`, `just build-stark-cli`
and `just check-recursion-vendor`. Keep the following output local until
the release owner approves publication.

```sh
mkdir -p .local/review
python3 -B scripts/hash-based/test_ethereum_review.py
python3 -B scripts/hash-based/audit-ethereum-verifiers.py --candidate > .local/review/source.json
```

The source report requires no RPC or signer. It names the Git commit
and tree, the generator and prover pins, the 16-slot key, and the direct
transact and consolidate constants and data. For each of the 13 roles it
records compiler settings, compiler input hashes, creation code hashes
and immutable targets and locations. The five data contracts return table
bytes from their constructors. Their hashes cover those bytes. The other
runtime hashes cover templates before address substitution. The envelope
inventory identifies five dependency locks and the memo and X-Wing code
paths to review against the [hybrid encryption analysis](../../releases/qualification/pq-encryption/release-review.md).

After deployment on a fork or L1, run the comparison below with
`--candidate --run "$run"`. This additionally requires the receipt
revision to equal the clean checkout and checks each linked runtime.
Keep the environment, block hash and input digest with the comparison.
`--run` alone remains available for comparisons across revisions.

| Record separately for [#127](https://github.com/Polylog-Labs/seal-mono-repo/issues/127) | What the release owner needs |
| --- | --- |
| Code and measurements | Source and runtime reports from the same revision, signed build inputs, executed routes, receipt and payout reconciliation, skip and retry cases, and launch-host measurements. Keep fork evidence separate from live evidence. |
| Conditional results | Name the theorem, model, query budget and outstanding premises. The interactive estimate leaves the joint Fiat–Shamir and local extractor bounds open in [#270](https://github.com/Polylog-Labs/seal-mono-repo/issues/270). |
| Solidity custody | Record the independent review of asset backing, share conversion, fees, nullifiers, skipped and deferred payouts, privileged roles and direct exits. Include the findings and the revision used to retest them in [#3](https://github.com/Polylog-Labs/seal-mono-repo/issues/3). |
| Cryptography and privacy | Record the reviewed Plonky3 changes and SEAL adapters, Poseidon1 roles, AIR and verifier correspondence, transcript hiding including retries, and recipient anonymity, classical and quantum assumptions, key commitment, authenticated headers, recovery, padding and metadata visibility for the [#23 envelope review](https://github.com/Polylog-Labs/seal-mono-repo/issues/23). Identify exclusions. |
| Decisions | For each enabled route record the independent reviewer, reviewed commit, evidence, remaining assumptions, disposition, release owner and decision date. The generated reports contain no approvals. |

Repeat the affected review when the corresponding source, dependency,
compiler, prover, key, transcript, envelope or deployment configuration
changes. Rebuild and compare new bytecode and immutable links after a
change to any of their inputs. Repeat custody and privacy checks for
changed routes. Use `just compare-release-sources` to identify differences
against the reviewed revision. Preserve the prior evidence and link the
new results to the change.

#### Rebuild and compare the L1 verifiers

From the checkout under review, run `just build-contracts` and `make seal-stark`. Start an independent loopback Anvil on port 18545 to evaluate the data-contract constructors. With the finalized deployment directory in `$run`, record the comparison.

```sh
python3 scripts/hash-based/audit-ethereum-verifiers.py --run "$run" > ethereum-verifier-runtimes.json
```

The audit regenerates the direct verifiers, hasher and 16-slot recursive verifier, checks the compiler’s source hashes, and reconstructs the deployed runtimes with their recorded constructor values. It compares all 13 runtime images with both the chain and the receipts at one block. The JSON names the source and deployment commits, generator and root-key digests, block hash and comparison for each contract. A mismatch exits nonzero. For public Ethereum it uses the finalized block by default. A fork run records its origin separately.

The [Ethereum fork runtime comparison](evidence/ethereum-verifier-runtimes-fork.json) records a rehearsal from Ethereum block 26,609,377. All 13 regenerated Solidity sources matched the reviewed checkout. At fork block 26,609,493 the 13 reconstructed runtime images matched both the installed code and the named deployment receipts. Repeat this comparison on the frozen release candidate and record its public L1 block before opening deposits.

#### Exercise the hosted build with a fresh fork relayer

Choose a recent Ethereum block with enough time left on the ETH/USD and USDC/USD rounds for the rehearsal. A cold prover build can outlast an oracle round. Build the binaries first if necessary, then use the finalized loopback run from the deployment procedure above. If its head trails wall time, advance the local Anvil timestamp and mine a block so the relayer’s normal freshness check passes. In a clean operator checkout, set `SEAL_DEPLOYMENT_RUN` to the run directory and run `make init`. Fund the generated executor with fork ETH, select `profitable` mode in its private relayer configuration, and run `make run`. Use the same loopback RPC and relayer URLs that the wallet catalog records. Point the catalog’s relayer URL at the [documented reverse proxy](SIMPLE_RELAYER.md), and bind the relayer to a separate loopback port. The proxy supplies the socket peer address in `X-Real-IP`.

Serve the wallet built for the [fork manifest](#record-one-unsigned-ethereum-fork-manifest) from `apps/web/dist` with Vite preview on loopback. Keep the same clean checkout and Bash array, including binary order, for both Chromium runs. Save the evidence outside the checkout.

```bash
node --experimental-strip-types scripts/tests/integration/ethereum-bootstrap.ts \
  --run "$run" --wallet "$wallet_origin" --executor "$executor_address" \
  --evidence "$output_file" "${fork_args[@]}"
```

With `--fork-evidence`, the check reconstructs the manifest from the current deployment, source tree, wallet output and binaries. The head may advance, but the original verification block must retain its hash. Before starting Chromium, the check downloads and hashes every file in the local inventory from the wallet origin. Compare `forkManifestSha256` in both receipt files with the SHA-256 of `$run/fork-manifest.json` and `verifiedSiteFiles` with the inventory count. Omitting the array runs the flow without recording this link.

The check compares the served wallet catalog with the deployment record and all advertised position IDs with the relayer. It also checks that the executor advertised by the service is the public address printed by the fresh initialization. Two fresh holders make an idle ETH deposit, a private payment, a withdrawal and an Aave ETH deposit in Chromium. The Aave check verifies the increase in the pool’s aWETH balance.

The service must report the full release commit. For each direct relay, the test compares the quote in the accepted submission with the executor, deadline and public fee in the mined call. If the receipt includes a new root commitment, the quote must cover it. The test reconstructs the transfer fee commitment with the pool at the receipt block and checks output 2. The withdrawal must pay exactly the quoted fee and deliver the remaining ETH to the holder. The evidence records the fork receipts, the transfer commitment check, both public withdrawal fee amounts and the holder’s balance increase. Keep the submission, fee note and recovery data out of the report.

The [wallet and relayer fork receipts](evidence/ethereum-wallet-relayer-fork.json) record a clean operator initialization from 18 deployment transactions at source `9c8a199`, on a fork of finalized Ethereum block 26,609,377. The profitable relayer advertised the same seven positions as the hosted wallet. Chromium deposited 1 ETH, transferred 0.25 ETH to a second holder, withdrew 0.1 ETH gross and supplied 0.2 ETH to Aave. The second holder received 0.093017095437881514 ETH after the relayer fee. The report includes the wallet entry hash, relayer identity, receipts and the pool’s aWETH balances around the deposit.

#### Rehearse a holder withdrawal during a relayer outage

On a loopback Ethereum fork, leave the wallet and chain RPC online and take the configured rehearsal relayer offline. Run the holder exit against the same hosted catalog.

```bash
node --experimental-strip-types scripts/tests/integration/ethereum-bootstrap.ts \
  --run "$run" --wallet "$wallet_origin" --offline-exit \
  --evidence "$run/holder-exit.json" "${fork_args[@]}"
```

The [holder exit receipts](evidence/ethereum-holder-exit-fork.json) record the holder funding a note and withdrawing 0.1 ETH from the production-built wallet. The configured relayer refused connections before and after the exit. At fork block 26,609,542 the holder signed the transaction, paid its gas and received the full payout with zero relayer fee. Both input nullifiers changed from unspent to spent. The funded Sepolia rehearsal remains tracked in [#54](https://github.com/Polylog-Labs/seal-mono-repo/issues/54).
