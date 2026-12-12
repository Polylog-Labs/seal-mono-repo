# Direct withdrawal on a mainnet fork

The rehearsal used source candidate `7991d5cb9b67344aded78a43bc5f33c0ba6009cf`
from #632 and its pinned single-threaded browser prover. Anvil 1.5.1 forked
Ethereum block 26,606,047, hash
`0xd2990040e73718bf4f71b113127a6f618f9eb7388f1b5a5c3fe11ef15efb9359`,
with local chain ID 31337. The harness deployed the candidate pool and
verifier on the fork and funded synthetic test accounts locally.

Stage 2 claimed a pending payment and then sent a direct `transact` with
`bob.withdraw(bobSigner, …)`. The [captured receipt and state reads](direct-withdraw-receipt.json)
identify the direct transaction independently of any later relayed call.

| Field | Observation |
| --- | --- |
| Transaction | `0x7d45c2a0bdb60f403c6085b3352cb3808b5ddf829669c3a4b71e2cb60925f124` |
| Local receipt | Success in block 26,606,079, hash `0xacdead4355470d71b767eda07dea3dedc612b6e2003458e4eb1609dcb3e1113d` |
| Sender | `0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC` |
| Recipient | `0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266` |
| Pool | `0x61b1179E34c9Dce200259FeBa1Df02551B304112` |
| Verifier | `0x96Bf7460A2c251D8D4BC5Dc15C396206CB0596F9` |
| Selected root | `0x614cd3315914bc1912ddeda77c2570482fb55fc9769f1e0c00471f873f883a57` |
| Root timestamp | 0 → 1,796,981,128 |
| First nullifier | `0x17c8458c06befd7a1049a3a43bca6a9f5413f69a59f786603f1239f70df5e2c4`, fresh → spent |
| Second nullifier | `0x3f4b4fdd50bf7e184f92ef806f8c0e5337082d17443a3654722dcdc509e366ca`, fresh → spent |
| Total idle ETH shares | 1,000,000,000,000,000,000 → 875,000,000,000,000,000 |
| Recipient balance (wei) | 9,999,997,691,455,542,302,573 → 10,000,122,691,455,542,302,573 |
| Sender balance (wei) | 9,999,999,991,220,908,262,793 → 9,999,999,983,348,136,777,435 |

The recipient gained 125,000,000,000,000,000 wei, equal to the preview
and the idle shares burned. The public fee was zero. The sender lost
7,872,771,485,358 wei, equal to 5,464,254 gas at 1,440,777 wei per gas.

## Model comparison

| Model | Observed on the fork |
| --- | --- |
| `commit` and `useRoot` | The decoded root equalled the pre-call current root. The call set its previously zero timestamp to the settlement block timestamp. |
| `TxStep` and `settleTx` | The direct call's two decoded nullifiers changed from fresh to spent. The receipt includes the `Transact` log with the output commitments. |
| `redeem` and `payout` | Outstanding idle shares decreased by the public withdrawal amount. The distinct recipient received the full payout and the sender paid gas. The Lean model accounts for payout balances and leaves transaction fees to the chain environment. |

`SealPool.txStep_spec` describes the effects of an admitted model step.
`SealPool.nullifiersOnce` and `SealPool.payoutsBound` apply across the
model's reachable states. `SealPool.Example.nonvacuous` establishes a
reachable payout in the model's example. Each of these four existing
theorems reports `[propext, Quot.sound]` under `#print axioms`.
The table records one execution of the candidate contracts.

The [current model](../README.md) proves idle and Aave backing and
constructs a holder withdrawal in each mode under its stated premises. The
receipt above covers idle ETH. `Frontier.reachable_root`
relates the incremental algorithm to the padded tree for every reachable
state. The [Solidity comparison](../../../seal-pool/packages/contracts/test/seal/SealPoolFrontier.t.sol)
checks the pool's branch registers and its actual Poseidon path hasher on
concrete deposits and at synthetic capacity boundaries.

The next implementation obligation is to relate the deployed call's
decoded public values and storage to `TxStmt` and the model state. This
includes the EVM layout and assembly for the frontier and the correspondence
of the hashers. Verifier acceptance must also supply the witness assumed
at the model boundary. A successful receipt cannot establish either universal
property.

## Replay

From the PR checkout, use Node 24, Forge and Anvil 1.5.1, and a read-only
Ethereum RPC that serves state at block 26,606,047. The harness prints
the fork block hash and a `DIRECT_WITHDRAW` line with the receipt and
paired state reads. Fresh proof randomness and local block timestamps
can change the transaction hash and execution gas.

```sh
node scripts/build/link-workspace.ts
npm --prefix config/npm ci
npm --prefix seal-pool/packages/sdk run build
node scripts/build/solidity-deps.ts
(cd seal-pool/packages/contracts && forge build)
STARK_SDK_FORK_BLOCK=26606047 node scripts/tests/integration/stark-sdk-fork.ts
(cd formal-verification/hash-based && lake build)
(cd formal-verification/hash-based && lake env lean --stdin <<'LEAN'
import SealPool
#print axioms SealPool.txStep_spec
#print axioms SealPool.nullifiersOnce
#print axioms SealPool.payoutsBound
#print axioms SealPool.Example.nonvacuous
LEAN
)
```


## Reclaim candidate rehearsal

The [second receipt and state reads](reclaim-fork-direct-withdraw.json) record
the wallet reclaim candidate `f4be093c71e24938de4f0d17521382bda26e6db6` on an Anvil fork
of Ethereum block 26,608,214. The direct transaction consumed two fresh nullifiers
and burned 125,000,000,000,000,000 idle ETH shares. The recipient gained the same number of wei.
The sender paid 5,449,574 gas. All eleven SDK stages passed, including the later
seven-day reclaim and the separate relayed settlement. The comparison above
still leaves the deployed bytecode refinement open.

## Wallet exit during a relayer outage

A [separate rehearsal](../../../docs/operations/evidence/ethereum-holder-exit-fork.json)
used the built wallet on a local chain-1 fork of Ethereum block 26,609,260.
The relayer was unreachable before and after submission, with zero successful
responses. The holder paid 5,505,422 gas and withdrew 0.1 ETH with no relayer
fee. The evidence identifies its own source revision, wallet bundle, deployment
plan, transaction and balance changes. The subsequent Lean proofs do not change
the contracts used for that execution.
