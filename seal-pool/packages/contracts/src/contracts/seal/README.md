# Contracts

| File | Role |
|---|---|
| `SealPool.sol` | The pool: the pool manager's add-only `registerPosition`, deposits into listed positions (ETH, any ERC-20; idle or Aave, ETH through WETH), `transact`, `transactForAction`, `consolidate`, `settleVerified` (batches of 1–16 rows, called by `BatchSettlement`), payouts, the tree |
| `TransactPV.sol` | The 76 public values of a transact proof, the `ctx` encoding and the pool `scope` (docs/SPEC.md §1.6, §2.2) |
| `ConsolidatePV.sol` | The 93 public values of a consolidation proof (docs/SPEC.md §6.2) |
| `ConsolidateVerifierP100T.sol`, `ConsolidateConstraintsP100T.sol` | GENERATED (`seal-stark gen-sol-consolidate`): the direct verifier of `ConsolidateAir<8, 1>` at P100T (docs/SPEC.md §6.9) |
| `ITransactVerifier.sol` | The direct transact verifier's interface |
| `TransactVerifierP100T.sol` | GENERATED (`seal-stark gen-sol-transact`): the direct verifier of `TransactAir<2, 3>` at P100T: transcript, DEEP, FRI, Merkle (docs/SPEC.md §5) |
| `TransactConstraintsP100T.sol` | GENERATED: the constraint check at ζ, deployed by the verifier's constructor and called by STATICCALL |
| `generated/TransactP100TConstants.sol`, `generated/TransactP100TData.sol` | GENERATED: the verifier's constants and its data contract (seeds, tables) |
| `IRootVerifier.sol` | The batch root verifier's interface |
| `RootVerifierTransact16P100.sol`, `generated/RootTransact16P100*.sol` | GENERATED (`seal-stark gen-sol-root`): the batch root verifier of 16 transact slots with split path authentication, from `test/fixtures/seal/batch/root16.key` (docs/SPEC.md §A.9, §B) |
| `settlement/BatchSettlement.sol` | The batch route: `authenticateCompact` (FRI and input paths), `certify`, `settle`; the pool's `rootVerifier` and the only caller of `settleVerified` (docs/SPEC.md §B.4) |
| `IAaveV3.sol` | The slice of Aave V3's Pool and aToken ABIs the pool uses |
| `IntentAdapter.sol` | zkSwaps: limit and Dutch-auction intents filled by any solver (docs/SPEC.md §4.3), and the pool manager's fill fee (§4.9) |
| `IIntentSolver.sol` | The optional solver callback and the `IntentFill` it receives |
| `RfqAdapter.sol` | Atomic RFQ settlement. The maker has `publicOut = 0`. The taker may pay a public relayer fee from an idle position (docs/SPEC.md §4.4). |
| `DepositAdapter.sol` | Sponsored deposits: the owner signs (EIP-712, an ECDSA exception, docs/SPEC.md §4.8), a relayer submits and is paid a capped fee |
| `SealRouteSolver.sol` | A reference `IIntentSolver`: can fill without prefunding when the route covers the credit and fee. The solver address must hold no standing allowances, balances or privileged roles. It resets the exact allowances it grants for steps and adapter settlement. A non-exhaustive filter rejects common approval, transfer and multicall selectors at the route boundary (docs/SPEC.md §4.10) |
| `ConvertAdapter.sol` | Private idle ↔ Aave conversion of one token's value for an owner's precommitment (docs/SPEC.md §4.11) |
| `SealDepositAddressFactory.sol`, `SealDepositAddress.sol` | Deposit addresses: CREATE2 clones swept into the pool's `deposit` for a capped fee; the rescuer's EIP-712 rescue (an ECDSA exception, allowlisted in `scripts/hash-based/audit.sh`; docs/SPEC.md §4.12) |

The pool uses `verifiers/Poseidon1KB16.sol` (hasher) and `verifiers/generated/Poseidon1Zeros.sol`.
Tests and mocks: `test` (the adapters run against the mock verifier).
