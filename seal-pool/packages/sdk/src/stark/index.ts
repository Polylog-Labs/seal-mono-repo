/**
 * `@seal-pool/sdk/stark`: the SDK of the hash-based pool (docs/hash-based/SPEC.md).
 *
 * Every hash, key, note secret, commitment and nullifier comes from the prover's helpers
 * (`@seal-pool/prover`), passed in as `helpers`; proofs come from the injected `prove`. The one
 * check the helpers can't make, that a payment link's key is its note's recipient key, uses
 * `spendingKeyPk` (poseidon1.ts), tested against seal-core's vectors.
 */
export * from "./types.js";
export * from "./position.js";
export * from "./payout.js";
export * from "./abi.js";
export * from "./memo.js";
export * from "./address.js";
export * from "./history.js";
export { logPages, logRanges, type LogRange } from "./logPages.js";
export * from "./discovery.js";
export * from "./memoFeed.js";
export * from "./planner.js";
export * from "./intent.js";
export * from "./rfq.js";
export * from "./convert.js";
export * from "./margin.js";
export * from "./deposit.js";
export * from "./depositAddress.js";
export * from "./relayEnvelope.js";
export * from "./relay.js";
export * from "./market.js";
export * from "./inFlight.js";
export { spendingKeyPk } from "./poseidon1.js";
export * from "./vaultLiquidity.js";
export * from "./wallet.js";
export * from "./statement.js";
export * from "./statementPdf.js";

// Proof-agnostic modules, unchanged.
export * from "../rpc.js";
export * from "../finality.js";
export * from "../networkFee.js";
export * from "../protocolFees.js";
export * from "../pdf.js";
export * from "../recoverySheet.js";
export * from "../paymentAddressFormat.js";
export * from "../xwing.js";
export * from "../admission.js";
export {
  createRootPhrase,
  normalizeRootPhrase,
  RootPhraseError,
} from "../mnemonic.js";
