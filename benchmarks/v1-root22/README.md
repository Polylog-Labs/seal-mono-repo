# Review the 22-query V1 root

This historical comparison starts with the frozen 20-query release and
uses a temporary checkout to measure 22 root queries with 24 bits of
query grinding. Reproduce it on the pre-selection revision containing
the review harness in [#274](https://github.com/Polylog-Labs/seal-mono-repo/pull/274).
The release candidate already uses 22 root queries on the 16-slot route.
For the current qualification steps, see the [release checklist](../../docs/operations/MAINNET_RELEASE.md).

## Reproduce a paired run

Use a clean checkout with the [repository toolchains](../../CONTRIBUTING.md),
Foundry, Node 22, Python 3, jq, xxd and GNU time on Linux. Run from the
repository root with a free loopback port and space for a second native build.

```sh
just install
E2E_PORT=18554 E2E_THREADS=2 just review-v1-root 16 7
```

Each argument is an active count from 1 to 16. The default is 16.
The command runs the following checks.

1. Check the launch freeze and browser prover manifest. Apply
   [the candidate changes](profile.patch) to a temporary archive of HEAD.
   Only the 16-slot P100 native aggregate and fixture paths change
   parameters. The client uses 22 queries and intermediate layers use 48.
   The Rust relayer, Lean offsets and Ethereum creation hashes change with
   the root. The 8-slot Rust profile and deployed Sepolia inputs stay fixed.
2. Derive a fresh key and an eight-active Solidity fixture from the native
   prover. Check the SHA-256 of both keys and regenerate Solidity. Recompute
   the [interactive estimates](model.rs) from the client AIR, the intermediate
   tables and the two keys. The keys differ only in query count and FRI seed.
3. Check root arithmetic, compiled index operations, exported ABIs, split
   paths and pool settlement. Load the Ethereum creation artifacts through
   the release hash checks for each profile. The candidate changes three
   pins among the 18 creations, for `RootTransact16P100Data0`,
   `RootVerifierTransact16P100` and `BatchSettlement`. Regenerate the
   mirror's synthetic release vectors for the candidate key. Check the
   manifest and the Rust mirror against these test fixtures.
4. For each count, use two fresh local Osaka chains. Generate and admit the
   client proofs once, then replay the deposits and readmit the same proofs
   on the second chain. Authenticate both paths, certify and settle. Compare
   the Rust relayer's four calls to the mined calldata. Verify every payout,
   fee, spent nullifier, output count and replay skip. The active rows and
   final pool root must match. The full batch must also have the same public
   digest. Fresh padding can change the digest of a partial batch.

Set `V1_LEAN=1` to build both Lean projects and replay the candidate fixture.
The script removes the temporary candidate, local test notes and proofs
when it exits.

## Pricing and mixed assets

The reference gas measurements are stale for the candidate sources.
Set `ETHEREUM_MAINNET_RPC` to an Ethereum archive endpoint and install
native PostgreSQL with its programs on PATH or in `SEAL_LOCAL_PG_BIN`.
Choose a block served by that endpoint.

```sh
V1_MIXED_BLOCK=26614174 just review-v1-root 16 7
```

This adds the full Solidity release suite with fresh CLI and browser
proofs. Forge uses `ETH_RPC_URL` if set, otherwise the archive endpoint.
The sample run used a local Anvil fork pinned to the same block for
Forge.

The script measures gas again on a local fork, checks the block, runs the
relayer suite with the new pricing data, then tests the shipped wallet
prover and a release-mode Rust relayer at tiers 4 (with expiry), 8 and
16. Each quote must cover settlement and the root commit. The command
prints local binary hashes for identification. Target-host qualification
still requires the reviewed Linux build and `just qualify-mixed-batches`
on that host.

## Paired measurements

The initial ETH withdrawal experiment at `a1112d6a5` reused the same 16
admitted client proofs with the Ethereum compiler profiles. Both batches
paid the same recipients and fees and produced the same final pool root.

| Measure | 20 root queries | 22 root queries |
| --- | ---: | ---: |
| Query grinding | 24 bits | 24 bits |
| Conditional whole-tree estimate | 101.3716 bits | 103.6620 bits |
| Total gas for four calls | 18,368,683 | 19,373,798 |
| Gas per withdrawal, rounded | 1,148,043 | 1,210,862 |
| Largest transaction, certification | 9,293,486 | 9,772,391 |
| Total calldata | 206,224 bytes | 224,976 bytes |
| Proof prefix | 80,652 bytes | 86,180 bytes |
| Root verifier runtime | 21,523 bytes | 21,524 bytes |

The extra queries cost 5.47% in this sample. A repeat with 16 fresh proofs
used 18,497,769 and 19,322,290 gas, an increase of 4.46%. The second pair
also matched on the ordered rows, public digest, payments and final pool
root. The largest call at 22 queries used 9,767,377 gas in that run.

Gas excludes deployment, deposits, root commits and proving. Fresh
randomness, path sharing and the action mix affect measurements. Check
individual calls against 16,777,216 gas and the runtime against 24,576
bytes.

The [model](../../docs/hash-based/SOUNDNESS.md#8-the-batch-layers) adds
unrounded interactive error terms for 16 clients, 15 pair proofs, K, W and
R. Even eliminating the root term would give about 103.92 bits with the other
terms fixed. The estimate assumes a joint reduction. It leaves recursive
extraction, shared Fiat–Shamir queries, commitment binding and privacy open.
Before deploying this profile, review the pinned recursion code and
Poseidon1 constructions, check the release builds on the target host
and freeze the selected inputs.
