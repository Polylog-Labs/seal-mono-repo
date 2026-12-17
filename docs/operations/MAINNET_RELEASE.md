# Ethereum mainnet deployment

Check the candidate, deploy with deposits closed, then verify the [Safe transaction](#independently-check-the-deployment-before-opening-deposits) before [activation](#opening-deposits). The [launch decision](#launch-decision) covers deposits and each optional service separately.

Use the release commit and the records for the target chain and pool. Keep fork rehearsals, funded Sepolia receipts and live Ethereum observations separate.

## Recursive Ethereum candidate

The default prover in `0.4.0-default` uses 16 slots, 22 root queries and 24 bits of query grinding. All occupancies use the same key, including batches with only four or eight real slots. The eight-slot Rust fixture is a separate reference.

Run `just check-ethereum-build` on the candidate. It regenerates the verifier from the committed key, checks the prover, proof prefix and gas catalog, and checks all creation hashes and size limits against the Ethereum profile. Save the report with the full commit ID. This local check needs no RPC or signer.

Run `just check-launch-freeze` and compare any changes with `just compare-release-sources "$reviewed" "$candidate"`. Record their disposition in [#273](https://github.com/Polylog-Labs/seal-mono-repo/issues/273) before approving a new freeze. Tie [#270](https://github.com/Polylog-Labs/seal-mono-repo/issues/270) to the exact key. Use the matching binaries and key on [Sepolia](SEPOLIA_SANDBOX.md).

## Launch decision

The release owner decides when to open deposits and which relay services to offer. Continue to support holder exits independently of those decisions.

Record a named owner, candidate SHA, evidence link, decision and date per row in the [release record](https://github.com/Polylog-Labs/seal-mono-repo/issues/127). Mark deferred routes explicitly. Repeat the affected checks after any change to code, keys, binaries, configuration or operators.

| Scope | Evidence to record | Decision owner |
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

Regenerate the launch file and Safe hash for all twelve positions. Discard approvals for earlier lists. Verify the [custody and issuer risks](../../seal-pool/packages/contracts/deployments/LISTING.md) for each mode. Check the EURC/USD fee feed separately from the dollar stablecoins. No EURC swap pair is enabled by this profile. Keep XAUt deferred for separate qualification. Rehearse each enabled route, including a restored account withdrawing without the relayer.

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

After the release owner approves activation, import the verified file into the configured Safe. Compare the chain, pool address and each token and mode against the approved Ethereum profile and asset target. The zero address registers native ETH. Expect its idle and Aave positions and one idle WETH position. The Safe signers authorize the batch, and deposits open when it executes. Record the Safe transaction hash, execution receipt and each `PositionRegistered` event in the release manifest.

Use `just test-seal-fork` to rehearse activation with simulated owner approvals on a local chain-1 fork. Keep the resulting `.local/seal-pool-fork/deployment.json` with the fork evidence.

## Candidate manifest

Record the commit, chain ID, pool, deployment block, contract addresses and runtime hashes. Keep the creation, registration and settlement receipts with the [signed release inputs](../../scripts/release/README.md#the-manifest).

- Verify the [five prover files](../../releases/prover/seal-wasm/manifest.json) with `just test-release-prover`. It proves a transfer and a consolidation, checks batch admission and verifies both proofs in the EVM. Exercise the threaded prover in the hosted wallet.
- Compare the served bundle and workers with the candidate hashes. Check the [installed executables](../../scripts/release/README.md#verify-installed-executables) and the `root16.key` digest from `just check-ethereum-build` against the deployed verifier.
- Keep the [funded expiry receipts](COSTS.md#settlement-at-a-withdrawal-deadline). Expect a revert before certification, four payouts at the deadline and three one second later. Run the [deployment suites](#exercise-the-finalized-pool-in-the-sdk-and-settlement-suites) before testing the hosted wallet.

For earlier Sepolia pools, see the archived [Poseidon1 rehearsal](https://github.com/Polylog-Labs/seal-mono-repo/blob/a42e7304c96c3cc4d560d5976067d76609636596/docs/operations/evidence/SEPOLIA_POSEIDON1.md) and [runtime comparison](https://github.com/Polylog-Labs/seal-mono-repo/blob/a42e7304c96c3cc4d560d5976067d76609636596/docs/operations/evidence/SEPOLIA_RUNTIME_AUDIT.md).

### Open formal-verification assumptions

Formal verification does not gate launch. Record which assumptions apply to the selected candidate.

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

For an example of a resumed run, see the [deployment and activation receipts](evidence/ethereum-deploy-resume-fork.json).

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
changed routes. Compare changes with the [reviewed revision](#recursive-ethereum-candidate). Preserve the prior evidence and link the
new results to the change.

#### Rebuild and compare the L1 verifiers

From the checkout under review, run `just build-contracts` and `make seal-stark`. Start an independent loopback Anvil on port 18545 to evaluate the data-contract constructors. With the finalized deployment directory in `$run`, record the comparison.

```sh
python3 scripts/hash-based/audit-ethereum-verifiers.py --run "$run" > ethereum-verifier-runtimes.json
```

The audit regenerates the direct verifiers, hasher and 16-slot recursive verifier, checks the compiler’s source hashes, and reconstructs the deployed runtimes with their recorded constructor values. It compares all 13 runtime images with both the chain and the receipts at one block. The JSON names the source and deployment commits, generator and root-key digests, block hash and comparison for each contract. A mismatch exits nonzero. For public Ethereum it uses the finalized block by default. A fork run records its origin separately.

Repeat the [fork comparison](evidence/ethereum-verifier-runtimes-fork.json) on the release candidate and record its public Ethereum block before opening deposits.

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

Use the [earlier fork receipts](evidence/ethereum-wallet-relayer-fork.json) as a format example. Check the full position list against the current profile.

#### Rehearse a holder withdrawal during a relayer outage

On a loopback Ethereum fork, leave the wallet and chain RPC online and take the configured rehearsal relayer offline. Run the holder exit against the same hosted catalog.

```bash
node --experimental-strip-types scripts/tests/integration/ethereum-bootstrap.ts \
  --run "$run" --wallet "$wallet_origin" --offline-exit \
  --evidence "$run/holder-exit.json" "${fork_args[@]}"
```

Confirm the relayer stays offline, the holder pays gas, the full payout arrives with zero relay fee and both input nullifiers become spent. Keep the [fork receipts](evidence/ethereum-holder-exit-fork.json) separate from the [funded Sepolia run](https://github.com/Polylog-Labs/seal-mono-repo/issues/54).
