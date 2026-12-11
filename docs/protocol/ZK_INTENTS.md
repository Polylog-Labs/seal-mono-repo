# ZK intents

An order commits to the assets, amounts, deadline and execution terms accepted by its owner. A solver can fill an eligible order through `IntentAdapter.fill`. The adapter checks the proof-bound order and the required payment. A revert rolls back the fill. Published orders and on-chain fills reveal their public terms.

The [intent adapter](../../seal-pool/packages/contracts/src/contracts/seal/adapters/IntentAdapter.sol) defines the order hash, amount schedule and fee controls. The [route solver](../../seal-pool/packages/contracts/src/contracts/seal/routing/SealRouteSolver.sol) executes supported routes. See the [specification](../hash-based/SPEC.md) for settlement and privacy details.
