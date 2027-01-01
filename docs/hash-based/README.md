# SealPool proofs and settlement

SealPool holds ETH and tokens in idle and Aave positions. A wallet proves
that it can spend a note and that value is conserved. The pool checks the
proof, records spent nullifiers and appends the new commitments.

> See the [deployment guide](../operations/MAINNET_RELEASE.md#launch-gates) for release decisions.

## What you can do

| Action | What to check in the [specification](SPEC.md) |
|---|---|
| Deposit or sponsor a deposit | The asset, amount and funding transaction are public. The pool inserts the note commitment. Anyone can commit the new root. See §§4.1, 4.8 and 4.12. |
| Pay another account | A direct payment is final. A pending payment uses one nullifier for both claim and refund. Only one can settle. See §§1.7 and 4.13. |
| Withdraw or switch between idle and Aave | A withdrawal reveals the position, amount and payee. The conversion adapter enforces the output minimum. See §§4.2, 4.5 and 4.11. |
| Make an order, accept an RFQ or call a contract | Check which terms are public, how the action is bound to the proof and what the adapter may spend in §§4.3–4.5, 4.10 and 4.15. |
| Consolidate | Merge two to eight notes of one key and position into one output. See §6. |
| Settle a batch | One to sixteen transfers or withdrawals share a proof. A skipped row can still settle if its conditions later hold. See §B.4. |
| Recover an account | The words recover the keys. Some payments also require saved note data or available memos. See §§4.13–4.14 before testing recovery. |

The manager can list positions and set the intent fill fee. Listings are
additive. Aave liquidity, token behavior and the availability of the user's
note data still matter for exit. See §4.9 and the [direct exit conditions](../../formal-verification/hash-based/README.md#conditions-for-a-direct-exit).

## Try it

From the monorepo root, try a small batch with test parameters.

```sh
just demo-batch --params test --slots 4 --count 3
```

`--slots` sets the capacity and `--count` sets the number of wallet proofs. This example starts
with three proofs (●) and one padding slot (○). Each **Merge** checks two proofs and produces
one. **Hash** covers all slots in order. **Wrap** prepares the result for **Root**, the final
proof for the whole batch.

Add `--explain` to see the statement each proof exposes and the digest from the run.

```sh
just demo-batch --params test --slots 16 --explain
```

In this view, **Digest** checks the final merge's Poseidon1 root against the ordered slot
values. It computes `D = Keccak256(B)` over the [encoded values](SPEC.md#a5-root-statement-public-values)
`B`, including padding. **Wrap** and **Root** both expose the same `D`. The printed hex value
matches `digest` in `batch.json`.

Keccak also has a separate job in **Root**. The [root STARK](SPEC.md#a3-layers) uses
Keccak-256 for its Merkle commitments (including FRI) and Fiat-Shamir transcript. The EVM
can check authentication paths and derive challenges with its built-in `KECCAK256` opcode.
Earlier proofs use Poseidon1 because recursive circuits verify them.

For a full tree, specify `--slots` and omit `--count`. With no flags, `make demo` uses eight
wallet proofs in the 16-slot tree and checks the committed key. Proving times and proof sizes
come from the run. The gas table comes from a separate four-transaction Geth replay.

```sh
make demo
make demo DEMO_ARGS="--count 5"
just demo-batch --count 16
just test-seal-fork
```

Demo outputs go to `.local/hash-based/demo-batch`.
The relayer accepts batch client proofs made with `crates/target/release/seal-stark` or the
browser prover, queues them and settles them in batches of up to sixteen:
[the batch route](../../intent-service-rs/README.md#batch-route).

## Numbers

The pool has no overall deposit cap. Aave's reserve limits apply to Aave deposits.

| Question | Evidence |
|---|---|
| How much gas does a user action cost? | [§4.7](SPEC.md#47-gas-with-the-real-verifier) measures pool transactions with real proofs. Root commitment may cost an additional transaction. [Operating costs](../operations/COSTS.md) includes gas price scenarios and relayer measurements. |
| How much does verification alone cost? | The direct [transact](SPEC.md#53-gas-p100t) and [consolidation](SPEC.md#69-consolidateverifierp100t) tables separate execution, calldata and signed receipts for the release fixtures. |
| How much does a batch cost? | [§B.5](SPEC.md#b5-measurements) gives all four calls for eight actions under the 16-slot key. Divide total gas by the number that settled. Count skipped rows separately. |
| What runs in a browser? | [§7.5](SPEC.md#75-threads-and-measurements) covers isolation headers, fallback to one worker, compact proving, package sizes and the machines used for timing. |

### Earlier withdrawal benchmarks

**Quoted batches of 2–16.** Local Geth 1.17.11, Osaka rules, P100, distinct fresh ETH recipients and relayers, measured on the route before slots could be skipped. Each client fixed the payee, fee and deadline before proving. The three-transaction route authenticated input paths and FRI paths separately and then verified the proof prefix and settled all withdrawals.

| Withdrawals | Total gas | Gas per withdrawal | Largest signed transaction | Gas of final transaction |
| ---: | ---: | ---: | ---: | ---: |
| 2 | 16,574,585 | 8,287,293 | 87,862 bytes | 11,377,515 |
| 16 | 20,473,047 | 1,279,565 | 94,486 bytes | 15,181,817 |

For sixteen, separating certification and settlement used 20,542,326 gas over four transactions. Every transaction fit the 16,777,216 cap. The largest gas item on that route was certification at 10,884,843. These receipts cover settlement after the deposits and root commitment. Actual costs depend on the proof, payout mix and pool state. The two-user batch cost more per withdrawal than the direct route in this run. The fee coordinator publishes both prices. [Relayer operation and wallet flow](../../intent-service-rs/README.md#batch-route)

The worker uses lossless path compression and separate proof certification by default. A second replay used Geth 1.17.11 with 17 prior deposits, fresh ETH recipients and relayers, and an explicit 16,400,000 gas limit per settlement transaction. The test checked both nullifiers, all three outputs per withdrawal, recipient balances and fees.

| 16 withdrawals, four transactions | Input paths | FRI paths | Certify | Pay out | Total |
| --- | ---: | ---: | ---: | ---: | ---: |
| Osaka, 60M block | 2,698,950 | 2,472,690 | 10,884,865 | 4,366,283 | 20,422,788 |
| Amsterdam, 200M block | 4,318,104 | 3,955,608 | 10,968,785 | 12,565,363 | 31,807,860 |

On Osaka the three-transaction compact route cost 20,353,487 gas for sixteen and 17,021,913 for four. The default four-transaction route used 17,072,293 gas for four, compared with 17,974,860 for four direct withdrawals. On Amsterdam the four-transaction route for four cost 22,253,151 gas versus 20,790,880 for four direct withdrawals. At five, the same route used 23,418,054 gas versus 25,989,139 for five direct withdrawals. Proving compute, gas prices, fee margins and waiting time also affect user quotes.

## Design in brief

The direct client proofs use P100T with a hiding polynomial commitment scheme.
Transact has two input slots and three output slots. Consolidation has eight
input slots and one output. See [§2.8](SPEC.md#28-proof-system-and-measurements-p100t)
and [§6.8](SPEC.md#68-proof-system-measurements-and-tests) for trace dimensions,
constraint counts and proof sizes.

The batch client uses a different profile and binds its payment to the batch
tag. The recursive proof authenticates the ordered rows. Certification alone
does not spend a note. During [settlement](SPEC.md#b4-batch-settlement-normative)
the pool checks each real row against its current state.

The proof system uses the KoalaBear field and a quintic extension. Poseidon1
hashes notes, nullifiers and the depth-32 tree. The direct and root proofs use
Keccak in the transcript. The batch client uses Poseidon1. The
[profile table](SPEC.md#06-proof-system-and-profiles) and [settlement key analysis](SOUNDNESS.md#84-settlement-keys)
explain the interactive bounds and the assumptions needed to combine them.

## Layout

| Implementation | Location |
|---|---|
| Constraints, trace generation and direct verifier generator | [seal-air](../../crates/seal-air) and [seal-core](../../crates/seal-core) |
| Aggregation, root calldata and verifier generator | [seal-agg](../../crates/seal-agg) |
| Client proofs, CLI and browser package | [seal-client](../../crates/seal-client), [seal-stark-cli](../../crates/seal-stark-cli) and [seal-wasm](../../crates/seal-wasm) |
| Pool, adapters, settlement and verifiers | [Solidity](../../seal-pool/packages/contracts/src/contracts/seal), [Forge tests](../../seal-pool/packages/contracts/test/seal) and [fixtures](../../seal-pool/packages/contracts/test/fixtures/seal) |
| Wallet and memo handling | [SDK](../../seal-pool/packages/sdk/src/stark) and [reference memo client](../../clients/memo) |
| Commands and tests | [Recipes](../../scripts/just) and [end-to-end scripts](../../scripts/hash-based) |

## Status

The [Lean project](../../formal-verification/hash-based/README.md) states the
properties proved in the model. Review the remaining [soundness](SOUNDNESS.md)
and [zero-knowledge](ZK.md) obligations before relying on a security estimate.
The [design notes](OPEN_QUESTIONS.md) record earlier alternatives and decisions.
The [specification](SPEC.md) gives the current parameters.

### Prover memory

See [§B.5](SPEC.md#b5-measurements) for scratch space, memory and elapsed time
by machine, number of workers and batch size. Test the chosen settings under
the launch operator's actual storage and memory limits.
