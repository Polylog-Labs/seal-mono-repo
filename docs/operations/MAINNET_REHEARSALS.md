# Ethereum mainnet rehearsals

These are the fork drills for the [fork rehearsal gate](MAINNET_RELEASE.md#launch-gates). Run them on a loopback chain-1 fork once the [deployment](MAINNET_RELEASE.md#deploy-with-deposits-closed) there is finalized. Keep fork results separate from live Ethereum records.

## Candidate manifest

Record the commit, chain ID, pool, deployment block, contract addresses and runtime hashes. Keep the creation, registration and settlement receipts with the [signed release inputs](../../scripts/release/README.md#the-manifest).

- Verify the [five prover files](../../releases/prover/seal-wasm/manifest.json) with `just test-release-prover`. It proves a transfer and a consolidation, checks batch admission and verifies both proofs in the EVM. Exercise the threaded prover in the hosted wallet.
- Compare the served bundle and workers with the candidate hashes. Check the [installed executables](../../scripts/release/README.md#verify-installed-executables) and the `root16.key` digest from `just check-ethereum-build` against the deployed verifier.
- Keep the [funded expiry receipts](COSTS.md#settlement-at-a-withdrawal-deadline). Expect a revert before certification, four payouts at the deadline and three one second later. Run the [deployment suites](#exercise-the-finalized-pool-in-the-sdk-and-settlement-suites) before testing the hosted wallet.

## Record one unsigned Ethereum fork manifest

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

## Exercise the finalized pool in the SDK and settlement suites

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

## Exercise the maker, recovery and group payments on a separate app fork

Set `dir` to the directory containing the reviewed `seal`, `seal-intent-service` and `seal-stark` executables. Each command deploys a fresh local fixture. Compare the commit and SHA-256 values on the `APP_BINARIES` line with the release record. The launcher rechecks all three binaries, the batch root key and both browser prover modules when the test finishes. Without `--binaries`, it compiles the CLI in release mode and the relayer in debug mode.

```sh
just full-e2e-test --binaries "$dir" --builder-fallback
just full-e2e-test --binaries "$dir" --builder-restart
just full-e2e-test --binaries "$dir" --builder-expiry
just full-e2e-test --binaries "$dir" --restore-db --failover-rpc hash-based-core.spec.ts hash-based-deposit.spec.ts
just full-e2e-test --binaries "$dir" hash-based-batch.spec.ts --grep "a group of four payments"
```

Check that the group payment test ran to settlement. A skipped test leaves this check open. Allow at least 6 GB of free space for the batch prover. Save `.local/app-ui-e2e/rfq-builder.json` after each builder drill, before starting the next one. Check that the retry after restart settled both payments once and that expiry instead left both inventories intact and repaired the unused nonce. Measure inclusion with the selected public network operators separately.

## Record the exact Solidity and cryptography candidate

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

## Rebuild and compare the L1 verifiers

From the checkout under review, run `just build-contracts` and `make seal-stark`. Start an independent loopback Anvil on port 18545 to evaluate the data-contract constructors. With the finalized deployment directory in `$run`, record the comparison.

```sh
python3 scripts/hash-based/audit-ethereum-verifiers.py --run "$run" > "$run/ethereum-verifier-runtimes.json"
```

The audit regenerates the direct verifiers, hasher and 16-slot recursive verifier, checks the compiler’s source hashes, and reconstructs the deployed runtimes with their recorded constructor values. It compares all 13 runtime images with both the chain and the receipts at one block. The JSON names the source and deployment commits, generator and root-key digests, block hash and comparison for each contract. A mismatch exits nonzero. For public Ethereum it uses the finalized block by default. A fork run records its origin separately.

Repeat the [fork comparison](evidence/ethereum-verifier-runtimes-fork.json) on the release candidate and record its public Ethereum block before opening deposits.

## Exercise the hosted build with a fresh fork relayer

Choose a recent Ethereum block with enough time left on the ETH/USD and USDC/USD rounds for the rehearsal. A cold prover build can outlast an oracle round. Build the binaries first if necessary, then use the finalized loopback run from the [deployment procedure](MAINNET_RELEASE.md#deploy-with-deposits-closed). If its head trails wall time, advance the local Anvil timestamp and mine a block so the relayer’s normal freshness check passes. In a clean operator checkout, set `SEAL_DEPLOYMENT_RUN` to the run directory and run `make init`. Fund the generated executor with fork ETH, select `profitable` mode in its private relayer configuration, and run `make run`. Use the same loopback RPC and relayer URLs that the wallet catalog records. Point the catalog’s relayer URL at the [documented reverse proxy](SIMPLE_RELAYER.md), and bind the relayer to a separate loopback port. The proxy supplies the socket peer address in `X-Real-IP`.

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

## Rehearse a holder withdrawal during a relayer outage

On a loopback Ethereum fork, leave the wallet and chain RPC online and take the configured rehearsal relayer offline. Run the holder exit against the same hosted catalog.

```bash
node --experimental-strip-types scripts/tests/integration/ethereum-bootstrap.ts \
  --run "$run" --wallet "$wallet_origin" --offline-exit \
  --evidence "$run/holder-exit.json" "${fork_args[@]}"
```

Confirm the relayer stays offline, the holder pays gas, the full payout arrives with zero relay fee and both input nullifiers become spent. Keep the [fork receipts](evidence/ethereum-holder-exit-fork.json) separate from the [funded Sepolia run](https://github.com/Polylog-Labs/seal-mono-repo/issues/54).
