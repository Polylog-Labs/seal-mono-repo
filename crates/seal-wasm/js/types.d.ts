// Hand-written types of the JSON witnesses and results of the seal browser prover
// (docs/SPEC.md §7.2). A witness is the input of `seal-stark transact --witness FILE` /
// `seal-stark consolidate --witness FILE`; a result is the proof JSON of `--out`, plus
// `publicValues` and the output note. Amounts are decimal strings (they exceed 2^53),
// `chainId` and `expiry` numbers, addresses and 32-byte words 0x-hex.

/**
 * A note file, as `seal-stark note` / `seal-stark pending` / `seal-stark deposit --out` write it. Keep it secret:
 * `sk` spends.
 */
export interface NoteFile {
  /** The spending key: 8 canonical KoalaBear elements. */
  sk: number[];
  /** The precommitment's blinding: 7 canonical KoalaBear elements. */
  blind: number[];
  /** `pk(sk)` (checked when present). */
  pk?: string;
  /** A reclaimable (pending) note's opening (docs/SPEC.md §1.7): both keys and `rho`. */
  recipientPk?: string;
  refundPk?: string;
  /** 7 canonical KoalaBear elements. */
  rho?: number[];
  /** `token | mode << 160`, once funded. */
  position?: string;
  /** Shares of the note (decimal), once funded. */
  shares?: string;
  /** The note commitment (checked when present). */
  cm?: string;
  /** The precommitment (checked when present). */
  pre?: string;
  /**
   * The deposit hint of a precommitment derived from the recovery words (`depositNote`,
   * docs/SPEC.md §4.13): send it with the deposit.
   */
  depositHint?: string;
}

/**
 * The recovery words of a wallet that derives its key and note secrets from them (docs/SPEC.md
 * §1.2): 24 BIP-39 English words. Keep them secret: they spend every note of the account.
 */
export interface FromWords {
  words?: string;
}

/** The ctx fields of a proof (docs/SPEC.md §2.2); omitted optional fields are zero. */
export interface WitnessCtx {
  chainId: number;
  pool: string;
  relayer?: string;
  /**
   * The memo (docs/SPEC.md §4.13): 1,502 bytes, 0x-hex. The proof binds `memoHash =
   * keccak256(memo)`; the memo is returned beside the proof for delivery off chain and never
   * goes on chain. Give `memo` or `memoHash`, not both.
   */
  memo?: string;
  memoHash?: string;
  /** 32-byte action hint bound in the context, derived when using recovery words. */
  hint?: string;
  /** Unix time after which the pool refuses the proof. */
  expiry: number;
}

/**
 * The pool's leaves: lines `INDEX CM [CM...]` (the commitments at INDEX, INDEX + 1, ...), as in
 * the `--leaves` file; every index from 0 must appear once.
 */
export type Leaves = string[];

/**
 * A root and the path of each input's leaf to it (32 sibling digests, from the leaf up), in
 * `inIndex` order: what `PoolTree.membership` and `sparseMembership` return, and what a
 * witness may give instead of `leaves` (docs/SPEC.md §7.2). The prover checks that each path
 * leads from the input's commitment to `root`.
 */
export interface Membership {
  root: string;
  paths: string[][];
}

/**
 * Where the inputs sit in the pool: every leaf under the root the proof names (`leaves`), or
 * that root and the inputs' paths (`root` and `paths`, a `Membership`), which stay the same
 * size as the pool grows. Give one of the two, not both.
 */
export interface PoolWitness {
  leaves?: Leaves;
  root?: string;
  paths?: string[][];
}

/**
 * A transfer or withdraw (`proveTransact`). With `words`, the change and the notes to self
 * derive from the words and the first nullifier, and the context binds the action's hint
 * (docs/SPEC.md §1.2, §4.13).
 */
export interface TransactWitness extends WitnessCtx, FromWords, PoolWitness {
  /** One or two funded notes of one position. */
  in: NoteFile[];
  /** The leaf index of each `in` note: one commitment can sit at several leaves. */
  inIndex: number[];
  /** Output 0's precommitment; without it, output 0 is a zero-share note to self. */
  toPre?: string;
  /** With `words`, instead of `toPre`: output 0 as the account's own note (a split). */
  toSelf?: boolean;
  /** With `words`, instead of `toPre`: a pending payment to this key (docs/SPEC.md §1.7). */
  toPendingPk?: string;
  /** With `words`, instead of `toPre`: a pending payment to the action's payment link. */
  toLink?: boolean;
  toShares?: string;
  /** Output 2: the relayer's private fee note (docs/SPEC.md §2.1); else a zero-share note to self. */
  feePre?: string;
  feeShares?: string;
  /** Pending inputs: refund them with the sender's key instead of claiming them (§1.7). */
  refund?: boolean;
  /** Shares paid out of the pool to `recipient` (minus `fee` to `relayer`). */
  publicOut?: string;
  recipient?: string;
  fee?: string;
  /** Nonzero: `transactForAction` (an adapter), else `transact`. */
  actionHash?: string;
  /**
   * With `words`: the hint's operation (docs/SPEC.md §4.13), when the default (refund, split,
   * transfer, direct or withdraw from the other fields) is not it.
   */
  hintOp?:
    | "withdraw"
    | "transfer"
    | "direct"
    | "split"
    | "refund"
    | "intent"
    | "conversion"
    | "rfq"
    | "consolidate";
  /** With `hintOp: "rfq"`: the shares the leg receives. */
  received?: string;
}

/**
 * A consolidation of 1..8 ordinary notes of one key and one position into one
 * (`proveConsolidate`).
 */
export interface ConsolidateWitness extends WitnessCtx, FromWords, PoolWitness {
  in: NoteFile[];
  /** The leaf index of each `in` note: one commitment can sit at several leaves. */
  inIndex: number[];
}

/** What both provers return. */
export interface ProofResult {
  position: string;
  root: string;
  /** The public values (76 for transact, 93 for consolidate), canonical field elements. */
  publicValues: number[];
  /** The same, as the CLI writes them. */
  pv: number[];
  /** The proof bytes for the verifier (`TransactVerifierP100T.verify(proof, pv)`). */
  proof: string;
  /** The SealPool method the calldata calls. */
  method: "transact" | "transactForAction" | "consolidate";
  /** ABI calldata of `method` on SealPool (selector included). */
  calldata: string;
  chainId: number;
  pool: string;
  relayer: string;
  /** keccak256 of the memo, bound in ctx: the only part of the memo the chain sees. */
  memoHash: string;
  /** The witness's memo, when it gave one: deliver it off chain with the proof. */
  memo?: string;
  /** The recovery hint submitted with the proof (docs/SPEC.md §4.13). */
  hint: string;
  expiry: number;
}

export interface TransactResult extends ProofResult {
  method: "transact" | "transactForAction";
  /** The two nullifiers and the three output commitments (payment, change, relayer fee). */
  nf: [string, string];
  cm: [string, string, string];
  publicOut: string;
  recipient: string;
  fee: string;
  actionHash: string;
  /** The change note (output 1), a note file of the first input's key. */
  changeNote: NoteFile;
  /** With `toSelf`, `toPendingPk` or `toLink`: the account's note file of output 0. */
  paymentNote?: NoteFile;
  /** With `toLink`: the payment link's note file, to hand to the payee. */
  linkNote?: NoteFile;
}

/**
 * A batch slot (`proveBatch`): the same witness as `proveTransact`, proved as a client proof of
 * the batch path (`P100_BATCH`, docs/SPEC.md §A.1) whose context binds `actionHash = BATCH_TAG`
 * (`"seal/batch"`, left-aligned and zero padded). The relayer aggregates it; it has no calldata of
 * its own.
 */
export interface BatchSlotResult extends Omit<TransactResult, "method" | "calldata"> {
  method: "batch";
  /**
   * The postcard `ClientProof` bytes (0x-hex) that `seal-stark batch-check --proof` and
   * `seal-stark aggregate` read; `verifyBatch(proof, publicValues)` checks them.
   */
  proof: string;
}

export interface ConsolidateResult extends ProofResult {
  method: "consolidate";
  nf: string[];
  cm: string;
  shares: string;
  /** The merged note, a note file of the inputs' key. */
  mergedNote: NoteFile;
}

/**
 * The pool's decoded logs for `rebuild` (docs/SPEC.md §4.14): the listed positions
 * (`PositionRegistered`) and the `Deposit`, `Transact` and `Consolidate` events in log order,
 * each with its transaction hash and hint (omitted when zero).
 */
export interface RebuildLogs {
  positions: string[];
  logs: (
    | { event: "Deposit"; tx: string; position: string; cm: string; index: number; shares: string; hint?: string }
    | { event: "Transact"; tx: string; nf: [string, string]; cm: [string, string, string]; firstIndex: number; hint?: string }
    | { event: "Consolidate"; tx: string; nf: string[]; cm: string; index: number; hint?: string }
  )[];
}

/** What `rebuild` returns. */
export interface Rebuilt {
  /** Every note the words rebuild, with its leaf index and whether it is spent. */
  notes: { index: number; spent: boolean; note: NoteFile }[];
  /** Pending payments to another account's key: found, but not openable from the chain. */
  unopened: { index: number; cm: string; position: string; shares: string }[];
}

/**
 * The kinds of note secrets (docs/SPEC.md §1.2) of `noteSecret`: a deposit's, a request's or an
 * action's own output's `blind`, a pending payment's `rho`, or the `blind` of a credit. The
 * index is the output slot for `output.rho`, the RFQ desk (below 8) for `credit.rho`, else 0.
 */
export type NoteSecretKind = "deposit.rho" | "output.rho" | "payment.rho" | "credit.rho" | "request.rho";
