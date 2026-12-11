# Sepolia runtime and deployment preflight audit

The [candidate manifest](../MAINNET_RELEASE.md#candidate-manifest)
freezes source `7991d5cb9b67344aded78a43bc5f33c0ba6009cf`. The audit
uses its release inputs. The PR base updates only the whitepaper.

**Disposition.** Sepolia is still running the previous batch deployment.
All 39 staging addresses match their pins and all 48 recorded getter reads
match the staging configuration. Of the candidate builds reconstructed
with the staging immutables, 24 match and four differ. Four staging
contracts are retired from the candidate and seven are external dependencies.
The checked-in Amsterdam creation pins also block the candidate's deployment
preflight. Funded candidate rehearsal requires a matching staging deployment.

## Runtime and configuration evidence

The [complete snapshot](sepolia-runtime-audit.json) records Sepolia
chain ID 11155111 and finalized block **12,315,029** (`0xbbe995`), hash
`0x0ee8a24696047cf0986ed678728ceb98e931eb402f69758ec39ac0673b622261`.
It includes runtime length and hashes for every entry in the deployment
journal, app pins and relayer pins. It records the pool's manager, verifier
and adapter relationships, the two deployed batch verifier addresses,
the mock Aave administration and reserves, the deposit domain separator
and all eleven listed positions. The four candidate disagreements are
shown below.

| Contract | Sepolia runtime Keccak-256 | Candidate runtime Keccak-256 at staging immutable values |
| --- | --- | --- |
| `RootTransact16P100Data0` | `0xa074f5457eeb3db77571092f7bd2d3814e80f5783787eb3d110d6d1f74f1155d` | `0x3c900e2c951630044249e9c1618a8056d1bbe5945c7e54f152356141530ca93d` |
| `RootVerifierTransact16P100` | `0x3ef202b539b2e2e7d6175604e0630943bda87fbe2fa77187362b68b03515b51e` | `0xa7608380371198a212649999d23de30ee869915fccf08477112bfe57cfa8ca67` |
| `BatchSettlement` | `0xe8c5e8f939eb75c9359bc471007863002a391b8fdb83b3363ca231e28fe39201` | `0xf7a39434d62f8a40e3f0035ede2676603ce9d7f345d559704e58fa702a969dd5` |
| `SealPool` | `0xe20aba2ef4de2609e4d7c3c2af1913a73abc47d5acfc4a0153625d7ebd64abd9` | `0x7d89076f87090e379fbd8e4c37af37ff096ff7845818da2bc624fdcb361630f4` |

For the two direct verifier suites and the sixteen-slot data images, the
audit uses local Anvil creation calls to obtain the data contract runtime.
For immutable-bearing runtimes it reconstructs the image from the compiler's
reference locations and the recorded staging configuration. The candidate hashes
in the table are address-substituted images for comparison. The new verifier
constructor needs a deployed data image matching its new key. The on-chain
wrapper's `eightSlotVerifier()` points to the staging verifier at
`0xe438AD776Fac8196615Bd72c103bAbEf5Bdc9510`. The candidate wrapper has only the
sixteen-slot verifier.

The compiler is Forge 1.5.1 with solc `0.8.36+commit.8a079791`, Cancun
and no CBOR metadata. The snapshot records each candidate artifact's
optimizer runs and via-IR setting. The direct verifier and constraint
artifacts use via-IR at 500 runs. The deployment artifact selection
uses 2,700 for the candidate root verifier, batch wrapper and pool.
The candidate `root16.key` SHA-256 is
`d02c4f8abedbe7cdde22bedc8b9ad964a42c8ba6ffee5e9afc41e1d947291236`.
Its packaged browser prover pin check passed across all five files and their
sources.

## Deployment rehearsal blocker

The audit recomputed every entry of `sepolia-create-gas.json` using
the same SHA-256 input as the deployment script. Fourteen creation pins
match. The four retired eight-slot entries still appear, and the creation
pins for the four contracts in the table differ from the candidate. The
local [Sepolia fork suite](../../../scripts/tests/integration/sepolia-aave-fork.ts)
stopped at block 12,315,083 in deployment bytecode preflight, before any
local deployment journal was created. The first assertion was
`RootTransact16P100Data0 differs from the Amsterdam rehearsal`.

The candidate's holder-signed local withdrawal is recorded in
[the direct-withdrawal evidence](../../../formal-verification/hash-based/evidence/DIRECT_WITHDRAW.md).
The existing [relayer fork suite](../../../scripts/tests/integration/relayer-seal-fork.ts)
covers direct relays, the four-transaction batch path, and a skipped spent
row. Its local service requires a non-root PostgreSQL environment. For a
funded run, the inputs are an approved candidate-matching staging deployment,
its creation-gas pins and keys, the deployed relayer artifact and public
configuration, and a funded holder and executor. Use the existing
[Sepolia deployment entry point](../../../scripts/deploy/sepolia.ts)
and [staging runbook](../SEPOLIA_SANDBOX.md). Preflight reads the chain without
broadcasting. The candidate-specific creation pins and spending authorization
are prerequisites for transaction submission.

Collect the app-to-relayer and chain receipts for each enabled route on
that deployment. For the holder-signed withdrawal, take the relayer offline
and record the root, nullifiers, outstanding shares, recipient balance
and sender gas. For reverted calls and skipped batch rows, capture balances
and nullifiers at the preceding and resulting blocks. Use #548 for the
outstanding suite coverage. #551, #552 and #575 describe the earlier
staging deployment and cutover.

The served browser bundle, installed relayer, optional CLI, and batch
prover executable and installed key still need deployment-side identities.
Mainnet addresses, assets, authorities and expected hashes are pending.
Independent comparison needs a second reviewer with the staging artifacts.
The release-owner dispositions for #400 and #368 and the approved release
claims remain open. The first proof PRs record the custody rehearsal,
lane-0 AIR result, Fiat–Shamir blocker and byte inventory.

## Replay

From the PR checkout, use Node 24, Forge/Cast/Anvil 1.5.1 and an approved
read-only Sepolia endpoint as `ETHEREUM_SEPOLIA_RPC`. A recent finalized
block is selected if the block argument is omitted. Exact archival replay
requires an RPC with state at `0xbbe995`.

```sh
node scripts/build/link-workspace.ts
npm --prefix config/npm ci
node scripts/build/solidity-deps.ts
(cd seal-pool/packages/contracts && forge build)
node scripts/build/release-stark-prover.ts --check
anvil --host 127.0.0.1 --port 18545 --hardfork cancun --gas-limit 100000000 &
anvil_pid=$!
trap 'kill "$anvil_pid"' EXIT
until cast chain-id --rpc-url http://127.0.0.1:18545 >/dev/null 2>&1; do
  kill -0 "$anvil_pid" || exit 1
  sleep 1
done
python3 scripts/hash-based/audit-sepolia-runtime.py 0xbbe995
```

`npm --prefix seal-pool/packages/sdk run build` followed by
`node scripts/tests/integration/sepolia-aave-fork.ts` runs the local
Sepolia rehearsal. The preflight failure is reproducible with the
candidate's current creation pins. Formal verification does not gate launch.
