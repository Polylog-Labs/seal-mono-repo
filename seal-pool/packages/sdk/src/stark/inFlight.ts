/**
 * Durable in-flight records. Every action is recorded before its proof leaves the device, and the
 * record lives in the saved, backed-up account state. It moves forward only on chain evidence,
 * never on a relayer's word, so a lost device, a dropped connection or a relayer that never sends
 * always resolves to one final state.
 *
 * On the hash-based pool a record's nullifiers and commitments are the proof's own public values
 * (`bytes32` hex): two nullifiers and three outputs for a transact, eight and one for a
 * consolidation. There is no checkpoint.
 */
import { AbiCoder, keccak256 } from "ethers";
import type {
  BatchSlotResult,
  ConsolidateResult,
  NoteFile,
  TransactResult,
  TransactWitness,
} from "./types.js";

export type InFlightState =
  | "proved"
  | "submitted"
  | "broadcast"
  | "mined"
  | "expired"
  | "replaced";
export const FINAL_IN_FLIGHT_STATES: readonly InFlightState[] = [
  "mined",
  "expired",
  "replaced",
];
/** What a recorded action does. Payments, claims and splits are relayed as transfers. */
export type InFlightOperation =
  | "withdraw"
  | "transfer"
  | "direct"
  | "split"
  | "claim"
  | "reclaim"
  | "convert"
  | "consolidate"
  | "rfq";

export interface InFlightRecord {
  /** keccak256(abi.encode(bytes32[] nullifiers, bytes32[] commitments)): one id per statement
   * (`inFlightId`). An exact retry keeps it; the same note with other amounts gets another. */
  id: string;
  operation: InFlightOperation;
  state: InFlightState;
  /** Device clock, milliseconds. Deadlines use chain time; a wallet-sent record with no
   * transaction hash also holds its notes for `WALLET_SEND_GRACE_SECONDS` from it. */
  createdAt: number;
  updatedAt: number;
  /** Chain time (unix seconds) after which the proof can never execute. */
  deadline: bigint;
  /** Every nullifier the proof publishes, dummies included. */
  nullifiers: string[];
  /** Every commitment the proof inserts: they prove it ran. */
  commitments: string[];
  /** Input commitments, reserved while the record is open. */
  notes: string[];
  /** Who sends it: a relayer, this device's funding wallet, or a pool application. */
  via: "relayer" | "wallet" | "application";
  /**
   * `batch`: a slot of the relayer's batch (`quoteId` names its status), which waits in the
   * relayer's queue up to its deadline. Absent: one transaction.
   */
  route?: "batch";
  /**
   * What `sendNow` proves again on the direct route over the same notes: the action's witness
   * fields (no secret; the wallet adds its words, root, relayer and fee).
   */
  resend?: { witness: Partial<TransactWitness>; refund?: true };
  /**
   * A cancelled action or dropped batch slot no longer reserves inputs.
   * Its nullifiers and commitments still reconcile against the chain.
   */
  released?: true;
  quoteId?: string;
  relayer?: string;
  transactionHash?: string;
  /** The transaction whose statement spent this record's notes instead. */
  replacedBy?: string;
  /** What to send again for a retry or a re-route: the same bytes, never a new proof. */
  /** What a retry sends again: the proof, its memo, and a consolidation's fee transact. */
  request?: {
    operation: InFlightOperation;
    proof: TransactResult | BatchSlotResult | ConsolidateResult;
    memo: string;
    paying?: { proof: TransactResult; memo: string };
    conversionPrecommitment?: string;
  };
}

export const isFinalInFlight = (state: InFlightState) =>
  FINAL_IN_FLIGHT_STATES.includes(state);

/** What the chain says right now. `spentBy` names the transaction that spent a nullifier, if known. */
export interface InFlightChainView {
  chainTime: bigint;
  spent: (nullifier: string) => boolean;
  inserted: (commitment: string) => boolean;
  spentBy?: (nullifier: string) => string | undefined;
}

/**
 * The next state of one record. A spent nullifier with every commitment on chain is `mined`; a
 * spent nullifier without them means another statement won (`replaced`); past the deadline with
 * nothing spent it can no longer land (`expired`). Otherwise the state is kept.
 */
export function reconcileInFlight(
  record: InFlightRecord,
  chain: InFlightChainView,
): { state: InFlightState; transactionHash?: string; replacedBy?: string } {
  if (record.state === "mined") return { state: "mined" };
  const spent = record.nullifiers.find((n) => chain.spent(n));
  const by = spent && chain.spentBy?.(spent);
  // Even after `expired` or `replaced`: the RPC may have been missing the log that landed it.
  if (spent !== undefined && record.commitments.every((c) => chain.inserted(c)))
    return { state: "mined", transactionHash: by ?? record.transactionHash };
  if (isFinalInFlight(record.state)) return { state: record.state };
  if (spent !== undefined) return { state: "replaced", replacedBy: by };
  if (chain.chainTime > record.deadline) return { state: "expired" };
  return { state: record.state };
}

/** Applies `reconcileInFlight` to every open record; returns true if any changed. */
export function reconcileInFlightRecords(
  records: InFlightRecord[] | undefined,
  chain: InFlightChainView,
  now = Date.now(),
) {
  let changed = false;
  for (const record of records ?? []) {
    const next = reconcileInFlight(record, chain);
    if (next.state === record.state) continue;
    record.state = next.state;
    if (next.transactionHash) record.transactionHash = next.transactionHash;
    if (next.replacedBy) record.replacedBy = next.replacedBy;
    record.updatedAt = now;
    changed = true;
  }
  return changed;
}

/**
 * How long past its deadline, in chain time, a payment that didn't land keeps its sender record. One
 * RPC missing a log must not delete the only copy of an opening.
 */
export const SENT_GRACE_SECONDS = 86_400n;

/**
 * How long a record that this device's funding wallet was to send, and that has no transaction
 * hash, holds its notes. A reload or a closed tab during the wallet prompt leaves such a record
 * open with nothing on its way; with no timeout its deadline never comes.
 */
export const WALLET_SEND_GRACE_SECONDS = 600n;

/**
 * Chain time until which an open record holds its notes: its deadline, or for a wallet-sent
 * record with no transaction hash, `WALLET_SEND_GRACE_SECONDS` after it was recorded, if that
 * comes first. Releasing early is safe: the record keeps reconciling from the chain, and an
 * action that spends the same notes spends the same nullifiers, so the pool runs only one.
 */
export function inFlightHoldsUntil(
  record: Pick<
    InFlightRecord,
    "via" | "transactionHash" | "state" | "createdAt" | "deadline"
  >,
) {
  if (
    record.via !== "wallet" ||
    record.transactionHash ||
    record.state === "broadcast" ||
    !Number.isFinite(record.createdAt)
  )
    return record.deadline;
  const grace =
    BigInt(Math.floor(record.createdAt / 1000)) + WALLET_SEND_GRACE_SECONDS;
  return grace < record.deadline ? grace : record.deadline;
}

/**
 * The hash of a transaction a wallet call broadcast before it failed. ethers v6 can reject after
 * the wallet sent it (a network error while it reads the transaction back) and names the hash in
 * `info.sendTransactionHash`; such an action is on its way, not refused.
 */
export function sentTransactionHash(error: unknown) {
  const hash = (error as { info?: { sendTransactionHash?: unknown } } | null)
    ?.info?.sendTransactionHash;
  return typeof hash === "string" && /^0x[0-9a-fA-F]{64}$/.test(hash)
    ? hash
    : undefined;
}

/**
 * An open record holds inputs until released or past its deadline or wallet grace period.
 */
export const holdsNotes = (record: InFlightRecord, chainTime: bigint) =>
  !isFinalInFlight(record.state) &&
  !record.released &&
  chainTime <= inFlightHoldsUntil(record);

/** Notes held by open records: not spendable by another action until the record is final. */
export function reservedByInFlight(
  records: InFlightRecord[] | undefined,
  chainTime: bigint,
) {
  const reserved = new Set<string>();
  for (const record of records ?? [])
    if (holdsNotes(record, chainTime))
      // By nullifier: notes with equal commitments (one deposit address, one amount) are separate
      // notes, and a relayed consolidation's fee transact lists its nullifier with the notes.
      for (const held of [...record.nullifiers, ...record.notes])
        reserved.add(held);
  return reserved;
}

/** A note an action in flight makes for the account itself, as its proof carries it. */
export interface InFlightOwnNote {
  position: string;
  shares: bigint;
  cm: string;
}

/**
 * The notes `record`'s proof (`request`) makes for the account itself: a transact's change
 * (output 1), a split's note to itself (output 0), a consolidation's merged note and a relayed
 * consolidation's fee transact's change. Empty notes are left out.
 */
export function inFlightOwnNotes(record: InFlightRecord): InFlightOwnNote[] {
  const request = record.request;
  if (!request) return [];
  const { proof } = request;
  const notes: (NoteFile | undefined)[] =
    proof.method === "consolidate"
      ? [proof.mergedNote]
      : [
          proof.changeNote,
          record.operation === "split" ? proof.paymentNote : undefined,
        ];
  if (request.paying) notes.push(request.paying.proof.changeNote);
  return notes.flatMap((note) =>
    note?.position && note.cm && note.shares && BigInt(note.shares) > 0n
      ? [
          {
            position: note.position,
            shares: BigInt(note.shares),
            cm: note.cm.toLowerCase(),
          },
        ]
      : [],
  );
}

export type InFlightChoice = "retry" | "reroute" | "cancel";
export interface InFlightView {
  /** One sentence: what this action waits for. */
  waitsFor: string;
  choices: InFlightChoice[];
  /** Seconds of chain time left before it can no longer land. */
  remaining: number;
}

/** What an open record waits for and what the person can do about it. */
export function inFlightView(
  record: InFlightRecord,
  chainTime: bigint,
): InFlightView {
  const remaining = Math.max(0, Number(record.deadline - chainTime));
  const choices: InFlightChoice[] = [];
  if (record.request) choices.push("retry");
  if (record.request && record.via === "relayer") choices.push("reroute");
  choices.push("cancel");
  const waitsFor = {
    proved: "Waiting to be sent. It hasn’t left this device.",
    submitted:
      record.via === "relayer"
        ? "Waiting for the relayer to send the transaction."
        : "Waiting for your wallet to send the transaction.",
    broadcast: "Waiting for the network to include the transaction.",
    mined: "Done.",
    expired:
      "It expired before it ran. Nothing moved; your funds are free again.",
    replaced: "Another action spent the same funds first. This one can’t run.",
  }[record.state];
  return {
    waitsFor,
    choices: isFinalInFlight(record.state) || record.released ? [] : choices,
    remaining,
  };
}

const later = (a: bigint, b: bigint) => (a > b ? a : b);

/** Adds or replaces a record by id, keeping the more advanced state. */
export function upsertInFlight(
  records: InFlightRecord[],
  record: InFlightRecord,
) {
  const at = records.findIndex((r) => r.id === record.id);
  if (at < 0) records.push(record);
  else if (record.state === "proved" && !isFinalInFlight(records[at].state)) {
    // A fresh attempt may prove the same statement: send its proof. After a release, start a new
    // hold without the previous transaction hash. An earlier proof can still land meanwhile.
    const held = records[at];
    records[at] = {
      ...(held.released ? record : mergeInFlight(held, record)),
      request: record.request,
      deadline: later(held.deadline, record.deadline),
    };
  } else records[at] = mergeInFlight(records[at], record);
}

const ORDER: InFlightState[] = [
  "proved",
  "submitted",
  "broadcast",
  "expired",
  "replaced",
  "mined",
];
/** Two copies of one record, e.g. from two backups: the more advanced state wins. */
export function mergeInFlight(
  a: InFlightRecord,
  b: InFlightRecord,
): InFlightRecord {
  if (a.id !== b.id) throw new Error("Different in-flight records");
  const [low, high] =
    ORDER.indexOf(a.state) <= ORDER.indexOf(b.state) ? [a, b] : [b, a];
  // A wallet broadcast takes precedence over a stopped prompt from
  // another device. A release of the broadcast itself still applies.
  const { released, ...prior } = low;
  const broadcastAfterPrompt =
    low.via === "wallet" &&
    low.state === "submitted" &&
    !low.transactionHash &&
    high.via === "wallet" &&
    high.state === "broadcast" &&
    high.transactionHash;
  return {
    ...prior,
    ...high,
    transactionHash: high.transactionHash ?? low.transactionHash,
    replacedBy: high.replacedBy ?? low.replacedBy,
    request: high.request ?? low.request,
    deadline: later(a.deadline, b.deadline),
    quoteId: high.quoteId ?? low.quoteId,
    relayer: high.relayer ?? low.relayer,
    ...((high.route ?? low.route) ? { route: high.route ?? low.route } : {}),
    ...((high.resend ?? low.resend)
      ? { resend: high.resend ?? low.resend }
      : {}),
    // A release at the same stage survives a restore in either order.
    ...(released && !broadcastAfterPrompt ? { released } : {}),
    // At the same state, a note either copy released (cancel) stays released, whichever comes first.
    notes:
      a.state === b.state
        ? a.notes.filter((n) => b.notes.includes(n))
        : high.notes,
    createdAt: Math.min(a.createdAt, b.createdAt),
    updatedAt: Math.max(a.updatedAt, b.updatedAt),
  };
}

/** Drops final records older than `keepMs`; open records are never dropped. */
export function compactInFlight(
  records: InFlightRecord[] | undefined,
  now = Date.now(),
  keepMs = 30 * 86_400_000,
) {
  return (records ?? []).filter(
    (r) => !isFinalInFlight(r.state) || now - r.updatedAt < keepMs,
  );
}

/** A statement's record id. */
export function inFlightId(
  nullifiers: readonly string[],
  commitments: readonly string[],
) {
  return keccak256(
    AbiCoder.defaultAbiCoder().encode(
      ["bytes32[]", "bytes32[]"],
      [nullifiers, commitments],
    ),
  );
}
