/**
 * The seam between the SDK and the hash-based prover, `@seal-pool/prover` (crates/seal-wasm/js,
 * docs/hash-based/SPEC.md §7). These are the prover's wire shapes, by its names: a witness is the
 * JSON of `seal transact --witness` / `seal consolidate --witness`, a result the proof JSON.
 *
 * The SDK computes no Poseidon1 or KoalaBear value of its own. Every key, note secret,
 * precommitment, commitment, nullifier and scope comes from the prover's synchronous helpers
 * (`StarkHelpers`), injected by the caller:
 * - a page passes `await loadHelpers()` (`@seal-pool/prover`, or the app's pinned loader);
 * - Node passes the module `@seal-pool/prover/node`.
 *
 * The pool's tree is the prover's too: a `PoolTree` kept between proofs gives each witness its root
 * and the inputs' paths (`Membership`).
 *
 * Digests are 0x-hex bytes32, field elements arrays of canonical numbers, shares decimal strings.
 */

/** A note file (SPEC §7.2). Keep it secret: `sk` spends. */
export interface NoteFile {
  sk: number[];
  blind: number[];
  pk?: string;
  recipientPk?: string;
  refundPk?: string;
  rho?: number[];
  position?: string;
  shares?: string;
  cm?: string;
  pre?: string;
  depositHint?: string;
}

/** The kinds of note secrets (SPEC §1.2). */
export type NoteSecretKind =
  | "deposit.rho"
  | "output.rho"
  | "payment.rho"
  | "credit.rho"
  | "request.rho";

/** The operations of an action's recovery hint (SPEC §4.13). */
export type HintOp =
  | "withdraw"
  | "transfer"
  | "direct"
  | "split"
  | "refund"
  | "intent"
  | "conversion"
  | "rfq"
  | "consolidate";

interface WitnessCtx {
  chainId: number;
  pool: string;
  relayer?: string;
  memo?: string;
  memoHash?: string;
  hint?: string;
  expiry: number;
  words?: string;
}

/**
 * A root and the path of each input's leaf to it (32 sibling digests from the leaf up), in
 * `inIndex` order (SPEC §7.2).
 */
export interface Membership {
  root: string;
  paths: string[][];
}

/**
 * Where the inputs sit in the pool: the root the proof names and the inputs' paths to it, which
 * stay the same size as the pool grows; or every leaf under that root (`INDEX CM [CM...]` lines).
 * One of the two, not both.
 */
interface PoolWitness {
  root?: string;
  paths?: string[][];
  leaves?: string[];
}

export interface TransactWitness extends WitnessCtx, PoolWitness {
  in: NoteFile[];
  /** The leaf index of each input: one commitment can sit at several leaves. */
  inIndex: number[];
  toPre?: string;
  toSelf?: boolean;
  toPendingPk?: string;
  toLink?: boolean;
  toShares?: string;
  feePre?: string;
  feeShares?: string;
  refund?: boolean;
  publicOut?: string;
  recipient?: string;
  fee?: string;
  actionHash?: string;
  hintOp?: HintOp;
  received?: string;
}

export interface ConsolidateWitness extends WitnessCtx, PoolWitness {
  in: NoteFile[];
  /** The leaf index of each input: one commitment can sit at several leaves. */
  inIndex: number[];
}

export interface ProofResult {
  position: string;
  root: string;
  publicValues: number[];
  pv: number[];
  proof: string;
  method: "transact" | "transactForAction" | "consolidate";
  calldata: string;
  chainId: number;
  pool: string;
  relayer: string;
  memoHash: string;
  memo?: string;
  hint: string;
  expiry: number;
}

export interface TransactResult extends ProofResult {
  method: "transact" | "transactForAction";
  nf: [string, string];
  cm: [string, string, string];
  publicOut: string;
  recipient: string;
  fee: string;
  actionHash: string;
  changeNote: NoteFile;
  paymentNote?: NoteFile;
  linkNote?: NoteFile;
}

/**
 * A batch slot (`proveBatch` of `@seal-pool/prover`): a transact witness proved as a client proof
 * of the batch path (`P100_BATCH`), bound to `actionHash = BATCH_TAG`. `proof` is the postcard
 * `ClientProof` bytes (0x-hex) the relayer checks and aggregates; there is no calldata.
 */
export interface BatchSlotResult extends Omit<
  TransactResult,
  "method" | "calldata"
> {
  method: "batch";
}

export interface ConsolidateResult extends ProofResult {
  method: "consolidate";
  nf: string[];
  cm: string;
  shares: string;
  mergedNote: NoteFile;
}

/** The pool's decoded logs as `rebuild` reads them (SPEC §7.3). */
export interface RebuildLogs {
  positions: string[];
  logs: (
    | {
        event: "Deposit";
        tx: string;
        position: string;
        cm: string;
        index: number;
        shares: string;
        hint?: string;
      }
    | {
        event: "Transact";
        tx: string;
        nf: [string, string];
        cm: [string, string, string];
        firstIndex: number;
        hint?: string;
      }
    | {
        event: "Consolidate";
        tx: string;
        nf: string[];
        cm: string;
        index: number;
        hint?: string;
      }
  )[];
}

export interface Rebuilt {
  notes: { index: number; spent: boolean; note: NoteFile }[];
  unopened: { index: number; cm: string; position: string; shares: string }[];
}

/**
 * The pool's tree, kept between proofs (the prover's `PoolTree`): `append` the pool's next
 * commitments in leaf order; `membership(leaves, indices)` is the root of the tree of the first
 * `leaves` of them and the path of each of `indices`, whatever the tree holds after them.
 */
export interface PoolTree {
  readonly length: number;
  append(leaves: string[]): void;
  membership(leaves: number, indices: number[]): Membership;
  /** Releases its memory in the prover's module. */
  free(): void;
}

/**
 * The prover's synchronous helpers: `Helpers` of `@seal-pool/prover`'s `loadHelpers`, and the same
 * functions of `@seal-pool/prover/node`, by their names and signatures. None proves.
 */
export interface StarkHelpers {
  /** A new, empty pool tree. */
  PoolTree: new () => PoolTree;
  /**
   * The root of the tree that holds only `cms` at `indices` (zeros elsewhere) and each one's path:
   * a key proof's (SPEC §4.16).
   */
  sparseMembership(indices: number[], cms: string[]): Membership;
  accountPk(words: string): string;
  noteSecret(
    words: string,
    chainId: bigint,
    pool: string,
    kind: NoteSecretKind,
    nonce: string,
    index: number,
  ): number[];
  requestPre(
    words: string,
    chainId: bigint,
    pool: string,
    nonce: string,
  ): string;
  precommitment(pk: string, blind: number[]): string;
  pendPre(recipientPk: string, refundPk: string, rho: number[]): string;
  noteCommitment(position: string, shares: string, pre: string): string;
  nullifier(sk: number[], cm: string, index: number, scope: number[]): string;
  pendingNullifier(
    pendPre: string,
    cm: string,
    index: number,
    scope: number[],
  ): string;
  scope(chainId: bigint, pool: string): number[];
  depositNote(words: string, chainId: bigint, pool: string): NoteFile;
  rebuild(
    words: string,
    chainId: bigint,
    pool: string,
    logsJson: string,
  ): Rebuilt;
  verifyTransact(proof: string, publicValues: number[]): boolean;
  verifyConsolidate(proof: string, publicValues: number[]): boolean;
  /** Whether a batch slot's `ClientProof` bytes prove exactly these 76 public values. */
  verifyBatch(proof: string, publicValues: number[]): boolean;
}

/** What a proof costs: the prover's reply (`ProofReply` of `@seal-pool/prover`, or the app's). */
export interface ProofReply<R> {
  result: R;
  /** Proving time, in milliseconds. */
  ms: number;
  memoryBytes?: number;
  threads?: number;
}

/**
 * Proves one statement. A page passes its worker (`apps/web/src/stark-prover.ts`); Node wraps
 * `@seal-pool/prover/node`'s `proveTransact` / `proveBatch` / `proveConsolidate` (`nodeProve`).
 * `batch` proves a transact witness as a batch slot (`BatchSlotResult`).
 */
export interface Prove {
  (
    kind: "transact",
    witness: TransactWitness,
  ): Promise<ProofReply<TransactResult>>;
  (
    kind: "batch",
    witness: TransactWitness,
  ): Promise<ProofReply<BatchSlotResult>>;
  (
    kind: "consolidate",
    witness: ConsolidateWitness,
  ): Promise<ProofReply<ConsolidateResult>>;
}

/**
 * A `Prove` over the synchronous provers of `@seal-pool/prover/node` (pass the module): each proof
 * runs on the calling thread, single-threaded.
 */
export function nodeProve(prover: {
  proveTransact(witness: string): unknown;
  proveBatch(witness: string): unknown;
  proveConsolidate(witness: string): unknown;
}): Prove {
  return (async (
    kind: "transact" | "batch" | "consolidate",
    witness: unknown,
  ) => {
    const text = JSON.stringify(witness);
    const started = performance.now();
    const result =
      kind === "consolidate"
        ? prover.proveConsolidate(text)
        : kind === "batch"
          ? prover.proveBatch(text)
          : prover.proveTransact(text);
    return { result, ms: performance.now() - started, threads: 1 };
  }) as Prove;
}
