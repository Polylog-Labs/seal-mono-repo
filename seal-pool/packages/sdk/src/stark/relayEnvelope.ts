/**
 * A relayed submission on the hash-based pool, as the relayer's wire contract defines it
 * (`scripts/tests/fixtures/relayer-wire/hash-based/types.ts`, #558): the quote, the actions'
 * calldata fields as JSON, and each proof and memo as a binary attachment, framed into the quote's
 * size class and sealed to its X-Wing submission key. Only proofs, public values, call fields and
 * memos travel; never an account secret.
 *
 * ```text
 * frame = be32(len(json)) ‖ json ‖ attachment_0 ‖ … ‖ attachment_{n-1} ‖ zero bytes
 * ```
 * A frame is exactly 98,304 bytes (96 KiB) for `withdraw` and `transfer`, 196,608 (192 KiB) for
 * `consolidate` and for a batch slot (`route: "batch"`); the class follows the operation and the
 * route, never the amounts.
 */
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  bytesToHex,
  concatBytes,
  hexToBytes,
  randomBytes,
  utf8ToBytes,
} from "@noble/hashes/utils.js";
import { encapsulateXWing, parseXWingPublicKey } from "../xwing.js";
import { MEMO_BYTES } from "./memo.js";
import type {
  BatchSlotResult,
  ConsolidateResult,
  TransactResult,
} from "./types.js";

export type RelayOperation =
  | "withdraw"
  | "transfer"
  | "consolidate"
  | "convert";
export const RELAY_OPERATIONS: readonly RelayOperation[] = [
  "withdraw",
  "transfer",
  "consolidate",
  "convert",
];
/**
 * How a relayer settles an action: `direct`, one transaction for one proof, or `batch`, a slot
 * of its batch settlement that it aggregates with up to 15 others (docs/hash-based/SPEC.md §B).
 */
export type RelayRoute = "direct" | "batch";
/** The operations a relayer quotes on the batch route: payments, claims, refunds, withdrawals. */
export const RELAY_BATCH_OPERATIONS: readonly RelayOperation[] = [
  "transfer",
  "withdraw",
];
/**
 * The batch route's fee tiers: a slot pays its share of a batch of `tier` slots, so a larger tier
 * is cheaper per slot and waits for more others (16 is the cheapest). 8 is the default.
 */
export const BATCH_TIERS = [4, 8, 16] as const;
export type BatchTier = (typeof BATCH_TIERS)[number];
export const DEFAULT_BATCH_TIER: BatchTier = 8;
/** How long a batch slot may wait for its batch, in seconds (its deadline): 1 h, 4 h or 12 h. */
export const BATCH_WINDOWS = [3600, 14400, 43200] as const;
export type BatchWindow = (typeof BATCH_WINDOWS)[number];
export const DEFAULT_BATCH_WINDOW: BatchWindow = 3600;
/**
 * The longest a slot over notes no committed root holds may wait: its proof names the pool's
 * current root, which the relayer commits when its batch starts, and any leaf landing first
 * leaves that root behind for good.
 */
export const FRESH_ROOT_BATCH_WINDOW: BatchWindow = 3600;
export const isBatchTier = (value: unknown): value is BatchTier =>
  (BATCH_TIERS as readonly unknown[]).includes(value);
export const isBatchWindow = (value: unknown): value is BatchWindow =>
  (BATCH_WINDOWS as readonly unknown[]).includes(value);

/**
 * The action hash every batch slot binds: `"seal/batch"` left-aligned in the word, zero padded
 * (`SealPool.BATCH_TAG`, `seal_core::domains::BATCH_TAG`).
 */
export const BATCH_TAG = `0x${Array.from("seal/batch", (c) =>
  c.charCodeAt(0).toString(16).padStart(2, "0"),
)
  .join("")
  .padEnd(64, "0")}`;

/** Withdrawals and conversions pay the relay fee from the public payout. */
export const relayPaysPublicFee = (operation: RelayOperation) =>
  operation === "withdraw" || operation === "convert";
/** The frame sizes: one transact, or a fee-paying transact and a consolidation. */
export const RELAY_SIZE_CLASSES = [98_304, 196_608] as const;
export type RelaySizeClass = (typeof RELAY_SIZE_CLASSES)[number];
export const RELAY_ENVELOPE_FORMAT = 4;
export const RELAY_ENVELOPE_SUITE = 2;
export const MAX_RELAY_PROOF_BYTES = 90_000;
/** A batch slot's `ClientProof` (about 95.3 KB) is larger than a direct proof (about 78 KB). */
export const MAX_RELAY_BATCH_PROOF_BYTES = 120_000;
export const MAX_RELAY_JSON_BYTES = 16_384;

/**
 * The frame of an operation on a route: a batch slot's proof does not fit the one-proof class,
 * so a batch submission takes the larger class.
 */
export const relaySizeClass = (
  operation: RelayOperation,
  route: RelayRoute = "direct",
): RelaySizeClass =>
  operation === "consolidate" || route === "batch" ? 196_608 : 98_304;

/** The relayer's quote (`POST /relay/quote`). Send it back unchanged. */
export interface RelayQuote {
  /** 64 lowercase hex digits; also the status id. */
  id: string;
  operation: RelayOperation;
  chainId: string;
  pool: string;
  /** Every action binds it as `ctx.relayer`. */
  relayer: string;
  feePosition: string;
  /** Token units for withdrawals and conversions, shares of `feePosition` otherwise. */
  fee: string;
  /** The precommitment output 2 pays: absent for public fees. */
  feeNote?: { pre: string };
  /**
   * `fee` prices the inline commit of the pool's current root: the action may prove against
   * that root (asked for with `newRoot` when its notes are newer than every committed root).
   */
  newRoot: boolean;
  /** Unix seconds: the quote's end and every action's `expiry`. */
  deadline: string;
  /** `batch` for a slot of the relayer's batch; absent (or `direct`) for one transaction. */
  route?: RelayRoute;
  /** A batch quote's fee tier (`BATCH_TIERS`); absent on the direct route. */
  tier?: BatchTier;
  sizeClass: RelaySizeClass;
  transport: "private-queue";
  submissionKey: string;
  networkCost: Record<string, unknown>;
  signature: string;
}

/**
 * One slot of the batch route's quote answer (`relayClient().batchQuotes`): a quote of its tier
 * (`quote.tier`) whose deadline is `window` seconds after the relayer issued it.
 */
export interface RelayBatchQuote {
  window: BatchWindow;
  quote: RelayQuote;
}

export interface RelayTransactAction {
  kind: "transact";
  proof: number;
  memo: number;
  pv: number[];
  recipient: string;
  relayer: string;
  fee: string;
  actionHash: string;
  memoHash: string;
  hint: string;
  expiry: string;
  /** The new note's precommitment, bound by a conversion's action hash. */
  conversionPrecommitment?: string;
}
export interface RelayConsolidateAction {
  kind: "consolidate";
  proof: number;
  memo: number;
  pv: number[];
  relayer: string;
  memoHash: string;
  hint: string;
  expiry: string;
}
export type RelayAction = RelayTransactAction | RelayConsolidateAction;

/** The JSON of a frame. */
export interface RelaySubmission {
  quote: RelayQuote;
  request: { quoteId: string; attachments: number[]; actions: RelayAction[] };
}

/** `POST /relay/submit`'s envelope. */
export interface RelayEnvelope {
  version: number;
  suite: number;
  kemCiphertext: string;
  nonce: string;
  /** The sealed frame and its tag, standard base64. */
  ciphertext: string;
}

/** One proved action and its memo, as the wallet hands it over. */
export interface RelayItem {
  proof: TransactResult | BatchSlotResult | ConsolidateResult;
  memo: string;
  conversionPrecommitment?: string;
}

const unhex = (s: string) => hexToBytes(s.startsWith("0x") ? s.slice(2) : s);
const lower = (s: string) => s.toLowerCase();

/** Standard base64 with padding, in the browser and in Node. */
export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
export function fromBase64(text: string): Uint8Array {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text)) throw new Error("Invalid base64");
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

/** The submission of `items` under `quote`: one transact, or the fee transact and a consolidation. */
export function relaySubmission(
  quote: RelayQuote,
  items: readonly RelayItem[],
): { submission: RelaySubmission; attachments: Uint8Array[] } {
  const kinds = items.map((i) =>
    i.proof.method === "consolidate" ? "consolidate" : "transact",
  );
  const expected =
    quote.operation === "consolidate" ? "transact,consolidate" : "transact";
  if (kinds.join() !== expected)
    throw new Error(`A ${quote.operation} submission carries ${expected}`);
  const batch = quote.route === "batch";
  if (items.some((item) => (item.proof.method === "batch") !== batch))
    throw new Error(
      batch
        ? "A batch quote carries a batch slot"
        : "A batch slot needs a batch quote",
    );
  if (
    batch &&
    items.some(
      (item) =>
        item.proof.method !== "batch" ||
        lower(item.proof.actionHash) !== BATCH_TAG,
    )
  )
    throw new Error("A batch slot binds the batch tag");
  if (
    items.some(
      (item) =>
        (quote.operation === "convert") !==
        (item.conversionPrecommitment !== undefined),
    )
  )
    throw new Error(
      "Conversion precommitments are required only for conversions",
    );
  const attachments: Uint8Array[] = [];
  const actions = items.map((item): RelayAction => {
    const p = item.proof;
    const proof = unhex(p.proof);
    const memo = unhex(item.memo);
    if (
      proof.length >
      (batch ? MAX_RELAY_BATCH_PROOF_BYTES : MAX_RELAY_PROOF_BYTES)
    )
      throw new Error("The proof is too large to relay");
    if (memo.length !== MEMO_BYTES)
      throw new Error("A relayed action carries a 1,502-byte memo");
    if (lower(p.relayer) !== lower(quote.relayer))
      throw new Error("The proof binds another relayer");
    if (BigInt(p.expiry) !== BigInt(quote.deadline))
      throw new Error("The proof's expiry is not the quote's deadline");
    attachments.push(proof, memo);
    const common = {
      proof: attachments.length - 2,
      memo: attachments.length - 1,
      pv: p.publicValues,
    };
    if (p.method === "consolidate")
      return {
        kind: "consolidate",
        ...common,
        relayer: lower(p.relayer),
        memoHash: p.memoHash,
        hint: p.hint,
        expiry: String(p.expiry),
      };
    return {
      kind: "transact",
      ...common,
      recipient: lower(p.recipient),
      relayer: lower(p.relayer),
      fee: p.fee,
      actionHash: p.actionHash,
      memoHash: p.memoHash,
      hint: p.hint,
      expiry: String(p.expiry),
      ...(item.conversionPrecommitment !== undefined
        ? { conversionPrecommitment: item.conversionPrecommitment }
        : {}),
    };
  });
  return {
    submission: {
      quote,
      request: {
        quoteId: quote.id,
        attachments: attachments.map((a) => a.length),
        actions,
      },
    },
    attachments,
  };
}

/** The frame: the JSON, the attachments and zeros, exactly `sizeClass` bytes. */
export function frameRelaySubmission(
  submission: RelaySubmission,
  attachments: readonly Uint8Array[],
  sizeClass: RelaySizeClass = submission.quote.sizeClass,
): Uint8Array {
  const json = utf8ToBytes(JSON.stringify(submission));
  if (json.length > MAX_RELAY_JSON_BYTES)
    throw new Error("The submission's JSON is too large");
  const out = new Uint8Array(sizeClass);
  new DataView(out.buffer).setUint32(0, json.length);
  out.set(json, 4);
  let at = 4 + json.length;
  for (const a of attachments) {
    if (at + a.length > sizeClass)
      throw new Error("The submission exceeds its size class");
    out.set(a, at);
    at += a.length;
  }
  return out;
}

/** The relayer's side of `frameRelaySubmission`. */
export function unframeRelaySubmission(frame: Uint8Array): {
  submission: RelaySubmission;
  attachments: Uint8Array[];
} {
  const length = new DataView(frame.buffer, frame.byteOffset).getUint32(0);
  const submission = JSON.parse(
    new TextDecoder().decode(frame.subarray(4, 4 + length)),
  ) as RelaySubmission;
  let at = 4 + length;
  const attachments = submission.request.attachments.map((n) => {
    const a = frame.slice(at, at + n);
    at += n;
    return a;
  });
  return { submission, attachments };
}

/** The additional data that binds an envelope to its quote, chain and pool. */
export function relayAad(
  quoteId: string,
  chainId: string | number | bigint,
  pool: string,
) {
  const id = bytesToHex(sha256(utf8ToBytes(`seal.relay-intent-id:${quoteId}`)));
  return utf8ToBytes(
    `seal.relay-intent:${id}:${chainId}:${pool.toLowerCase()}`,
  );
}

/** Seals a frame to the quote's submission key (envelope format 4). */
export function sealRelayFrame(
  quote: Pick<RelayQuote, "id" | "chainId" | "pool" | "submissionKey">,
  frame: Uint8Array,
  random: (length: number) => Uint8Array = randomBytes,
): RelayEnvelope {
  const receiver = parseXWingPublicKey(quote.submissionKey, "0x");
  const sealed = encapsulateXWing(receiver, random);
  let key: Uint8Array | undefined;
  try {
    const nonce = random(12);
    if (!(nonce instanceof Uint8Array) || nonce.length !== 12)
      throw new Error("Invalid encryption randomness");
    key = hkdf(
      sha256,
      sealed.shared,
      concatBytes(sealed.ciphertext, receiver),
      utf8ToBytes("seal.xwing.relay-key"),
      32,
    );
    return {
      version: RELAY_ENVELOPE_FORMAT,
      suite: RELAY_ENVELOPE_SUITE,
      kemCiphertext: `0x${bytesToHex(sealed.ciphertext)}`,
      nonce: `0x${bytesToHex(nonce)}`,
      ciphertext: toBase64(
        chacha20poly1305(
          key,
          nonce,
          relayAad(quote.id, quote.chainId, quote.pool),
        ).encrypt(frame),
      ),
    };
  } finally {
    sealed.shared.fill(0);
    key?.fill(0);
  }
}

/** `POST /relay/submit`'s body for `items` under `quote`. */
export function relayEnqueue(
  quote: RelayQuote,
  items: readonly RelayItem[],
  random?: (length: number) => Uint8Array,
): { quote: RelayQuote; envelope: RelayEnvelope } {
  const { submission, attachments } = relaySubmission(quote, items);
  const frame = frameRelaySubmission(submission, attachments);
  try {
    return { quote, envelope: sealRelayFrame(quote, frame, random) };
  } finally {
    frame.fill(0);
  }
}
