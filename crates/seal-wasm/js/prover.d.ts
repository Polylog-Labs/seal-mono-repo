// Types of the promise API (prover.js) over the prover's Web Worker (worker.js), docs/SPEC.md §7.
import type {
  BatchSlotResult,
  ConsolidateResult,
  ConsolidateWitness,
  TransactResult,
  TransactWitness,
} from "./types.js";

export type * from "./types.js";

/** The worker's reply to one proof. */
export interface ProofReply<R> {
  id: number;
  ok: true;
  result: R;
  /** Proving time in the worker, in milliseconds. */
  ms: number;
  /** The WASM linear memory after the proof: the prover's peak heap (all threads share it). */
  memoryBytes: number;
  /** Threads that proved: `navigator.hardwareConcurrency` when cross-origin isolated, else 1. */
  threads: number;
}

export interface Prover {
  /** A transact proof (P100T); a witness object or its JSON text. Rejects with the prover's error. */
  proveTransact(witness: TransactWitness | string): Promise<ProofReply<TransactResult>>;
  /** A batch slot (`P100_BATCH`, `actionHash = BATCH_TAG`) of a transact witness. */
  proveBatch(witness: TransactWitness | string): Promise<ProofReply<BatchSlotResult>>;
  /** A consolidation proof (P100T); a witness object or its JSON text. */
  proveConsolidate(witness: ConsolidateWitness | string): Promise<ProofReply<ConsolidateResult>>;
  /** Stops the worker; pending proofs never settle. */
  terminate(): void;
}

/** Starts the prover's module Web Worker: this package's `worker.js`, or `workerUrl`. */
export function createProver(workerUrl?: string | URL): Prover;

/**
 * The synchronous helpers of the single-threaded build (docs/SPEC.md §1.2-§1.7), with
 * `depositNote`, `rebuild`, the pool's tree for witnesses (`PoolTree`, `sparseMembership`; §7.2)
 * and the native verifiers (§5.7); none proves.
 */
export type Helpers = Pick<
  typeof import("./pkg/seal_wasm.js"),
  | "PoolTree"
  | "accountPk"
  | "depositNote"
  | "noteCommitment"
  | "noteSecret"
  | "nullifier"
  | "pendPre"
  | "pendingNullifier"
  | "precommitment"
  | "rebuild"
  | "requestPre"
  | "scope"
  | "sparseMembership"
  | "verifyBatch"
  | "verifyConsolidate"
  | "verifyTransact"
>;

/**
 * Loads the single-threaded build once (this package's `pkg/`, or `wasm`: a URL, the bytes or a
 * compiled module) and returns its synchronous helpers.
 */
export function loadHelpers(wasm?: string | URL | BufferSource | WebAssembly.Module): Promise<Helpers>;
