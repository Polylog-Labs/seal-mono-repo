/**
 * How payments on the hash-based pool travel between people:
 * - **SEAL address**: `SEAL_` and letters (`PositionWallet.paymentAddress`, SPEC §4.13): the
 *   receiver's key, viewing key and precommitment. A payment to it is either reclaimable (a pending
 *   note: the receiver claims it, the sender may take it back seven days after the pool committed
 *   a root that holds it) or direct (an ordinary note to the precommitment: final, nothing to
 *   claim). The sender chooses.
 * - **Payment file**: the SDK's `PositionPaymentFile` as JSON.
 * - **Payment link**: `…/#claim=` and a compact binary form of a link's payment file, which holds
 *   the link's one-time key and when it stops working.
 * - **A payment's own link**: `…/#payment=` and the same form of a payment to an address (only its
 *   receiver can claim it) or of a direct payment, for the sender to pass on.
 * Fragments never reach a server.
 */
import {
  PAYMENT_FORMAT,
  STACK,
  positionHex,
  type PositionPaymentFile,
} from "@seal-pool/sdk/stark";
import { getAddress, getBytes, hexlify, toBeHex } from "ethers";
import { en } from "../../shared/i18n/core";
import {
  PaymentLinkReader,
  decodeLinkBytes,
  encodeLinkBytes,
} from "./payment-link-wire";
import { shareBase } from "./network";
import {
  NOT_A_PAYMENT,
  UNSUPPORTED_FILE,
  UNSUPPORTED_LINK,
} from "./seal-errors";

/** The first byte of a hash-based payment link (`#claim=`). */
export const HASH_LINK_VERSION = 0x10;
/** The first byte of a payment to an address, or a direct payment, sent as a link (`#payment=`). */
export const HASH_PENDING_VERSION = 0x11;
/** A direct payment's code carries the blind its sender drew; 0x12 (without it) is refused. */
export const HASH_DIRECT_VERSION = 0x13;
const LINK_DAMAGED = en(
  "This payment link is incomplete or damaged. Ask the sender to copy the whole link again.",
);
/** A pending note's `rho` and a direct note's `blind` have seven field elements; a one-time
 * spending key has eight. */
const RHO_ELEMENTS = 7;
const BLIND_ELEMENTS = 7;
const SK_ELEMENTS = 8;

const elements = (values: readonly number[], length: number) => {
  if (
    values.length !== length ||
    values.some((v) => !Number.isInteger(v) || v < 0 || v >= 2 ** 32)
  )
    throw new Error(LINK_DAMAGED);
  return Uint8Array.from(
    values.flatMap((v) => Array.from(getBytes(toBeHex(v, 4)))),
  );
};
const readElements = (reader: PaymentLinkReader, length: number) =>
  Array.from({ length }, () => Number(reader.uint(4)));

/** A payment carried by a link: its file, and when the link stops working (milliseconds). */
export interface LinkedPayment {
  file: PositionPaymentFile;
  expiresAt?: number;
}

/**
 * The fragment code of a payment's file. A link's (`kind: "link"`) holds its one-time key and the
 * time it stops working; a payment to an address (`pending`) its opening, which only its receiver
 * can claim; a direct payment (`direct`) the precommitment it pays and the blind behind it.
 */
export function encodePaymentLink(
  file: PositionPaymentFile,
  expiresAt?: number,
) {
  const head = [
    toBeHex(file.chainId, 8),
    getAddress(file.pool),
    positionHex(file.position),
    toBeHex(BigInt(file.shares), 16),
  ];
  const pending = () => {
    if (!file.pending) throw new Error("This payment has no opening");
    return [
      toBeHex(BigInt(file.pending.recipientPk), 32),
      toBeHex(BigInt(file.pending.refundPk), 32),
      elements(file.pending.rho, RHO_ELEMENTS),
    ];
  };
  const commitment = toBeHex(BigInt(file.commitment), 32);
  if (file.kind === "link") {
    if (!file.linkSk) throw new Error("This link has no key");
    return encodeLinkBytes([
      Uint8Array.of(HASH_LINK_VERSION),
      ...head,
      ...pending(),
      elements(file.linkSk, SK_ELEMENTS),
      commitment,
      toBeHex(Math.floor((expiresAt ?? 0) / 1000), 8),
    ]);
  }
  if (file.kind === "pending")
    return encodeLinkBytes([
      Uint8Array.of(HASH_PENDING_VERSION),
      ...head,
      ...pending(),
      commitment,
    ]);
  if (!file.precommitment || !file.blind)
    throw new Error("This payment has no precommitment");
  return encodeLinkBytes([
    Uint8Array.of(HASH_DIRECT_VERSION),
    ...head,
    toBeHex(BigInt(file.precommitment), 32),
    elements(file.blind, BLIND_ELEMENTS),
    commitment,
  ]);
}

export function decodePaymentLink(code: string): LinkedPayment {
  let bytes: Uint8Array;
  try {
    if (code.length > 4000) throw new Error();
    bytes = decodeLinkBytes(code);
  } catch {
    throw new Error(LINK_DAMAGED);
  }
  const version = bytes[0];
  if (
    version !== HASH_LINK_VERSION &&
    version !== HASH_PENDING_VERSION &&
    version !== HASH_DIRECT_VERSION
  )
    throw new Error(UNSUPPORTED_LINK);
  try {
    const reader = new PaymentLinkReader(bytes.subarray(1));
    const chainId = Number(reader.uint(8));
    const pool = getAddress(hexlify(reader.take(20)));
    const position = positionHex(hexlify(reader.take(32)));
    const shares = reader.uint(16);
    if (!Number.isSafeInteger(chainId) || chainId <= 0 || shares === 0n)
      throw new Error();
    const base = {
      format: PAYMENT_FORMAT,
      stack: STACK,
      chainId,
      pool,
      position,
      shares: shares.toString(),
    } as const;
    if (version === HASH_DIRECT_VERSION) {
      const precommitment = hexlify(reader.take(32));
      const blind = readElements(reader, BLIND_ELEMENTS);
      const commitment = hexlify(reader.take(32));
      reader.finish();
      return {
        file: { ...base, kind: "direct", commitment, precommitment, blind },
      };
    }
    const recipientPk = hexlify(reader.take(32));
    const refundPk = hexlify(reader.take(32));
    const rho = readElements(reader, RHO_ELEMENTS);
    const pending = { recipientPk, refundPk, rho };
    if (version === HASH_PENDING_VERSION) {
      const commitment = hexlify(reader.take(32));
      reader.finish();
      return { file: { ...base, kind: "pending", commitment, pending } };
    }
    const linkSk = readElements(reader, SK_ELEMENTS);
    const commitment = hexlify(reader.take(32));
    const expires = Number(reader.uint(8));
    reader.finish();
    return {
      file: { ...base, kind: "link", commitment, pending, linkSk },
      expiresAt: expires ? expires * 1000 : undefined,
    };
  } catch {
    throw new Error(LINK_DAMAGED);
  }
}

/** `…/#claim=<code>` for a link, `…/#payment=<code>` for a payment to an address or a direct one. */
export function paymentLinkUrl(
  file: PositionPaymentFile,
  expiresAt?: number,
  base = window.location.href,
) {
  const url = new URL("/", shareBase(base));
  url.hash = `${file.kind === "link" ? "claim" : "payment"}=${encodePaymentLink(file, expiresAt)}`;
  return url.href;
}

/** The payment a `#claim=` or `#payment=` fragment carries; null for any other fragment. */
export function readPaymentLinkHash(hash: string): LinkedPayment | null {
  const at = hash.startsWith("#claim=")
    ? "#claim=".length
    : hash.startsWith("#payment=")
      ? "#payment=".length
      : 0;
  if (!at) return null;
  const linked = decodePaymentLink(hash.slice(at));
  // A link's fragment never carries a payment to an address, nor the other way round.
  if (hash.startsWith("#claim=") !== (linked.file.kind === "link"))
    throw new Error(LINK_DAMAGED);
  return linked;
}

/**
 * The `#claim=` or `#payment=` fragment of a link pasted as text: the whole URL (any origin), the
 * fragment alone, or the bare code, whose first byte names its kind. Links hold no whitespace, so
 * line breaks a chat added are dropped. Null for anything else, such as a payment file's JSON.
 */
export function paymentLinkFragment(text: string): string | null {
  const compact = text.replace(/\s+/g, "");
  if (compact.startsWith("{")) return null;
  const at = compact.indexOf("#");
  if (at >= 0) {
    const hash = compact.slice(at);
    return /^#(claim|payment)=/.test(hash) ? hash : null;
  }
  // Every code is far longer than a word typed by mistake.
  if (!/^[A-Za-z0-9_-]{64,}$/.test(compact)) return null;
  const version = decodeLinkBytes(compact.slice(0, 4))[0];
  if (version === HASH_LINK_VERSION) return `#claim=${compact}`;
  if (version === HASH_PENDING_VERSION || version === HASH_DIRECT_VERSION)
    return `#payment=${compact}`;
  return null;
}

/** A link pasted as text (`paymentLinkFragment`), read as its fragment is. */
export function readPaymentLinkText(text: string): LinkedPayment | null {
  const hash = paymentLinkFragment(text);
  return hash ? readPaymentLinkHash(hash) : null;
}

/** A payment file's text, as JSON. */
export function paymentFileText(file: PositionPaymentFile) {
  return JSON.stringify(file, null, 2) + "\n";
}

/** A payment file read back: a hash-based one, or a clear refusal. */
export function readPaymentFile(text: string): PositionPaymentFile {
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(NOT_A_PAYMENT);
  }
  if (!value || typeof value !== "object") throw new Error(NOT_A_PAYMENT);
  if (value.format === PAYMENT_FORMAT && value.stack === STACK) {
    if (
      !["pending", "link", "direct"].includes(String(value.kind)) ||
      typeof value.position !== "string" ||
      typeof value.shares !== "string" ||
      !/^\d+$/.test(value.shares) ||
      typeof value.commitment !== "string" ||
      typeof value.pool !== "string" ||
      !Number.isSafeInteger(value.chainId)
    )
      throw new Error(NOT_A_PAYMENT);
    return value as unknown as PositionPaymentFile;
  }
  if (
    typeof value.format === "string" ||
    value.version !== undefined ||
    value.payload !== undefined
  )
    throw new Error(UNSUPPORTED_FILE);
  throw new Error(NOT_A_PAYMENT);
}

/** A payment pasted or dropped in: a link (`paymentLinkFragment`), or a payment file's text. */
export function readPaymentText(text: string): LinkedPayment {
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) return { file: readPaymentFile(trimmed) };
  const link = readPaymentLinkText(trimmed);
  if (link) return link;
  throw new Error(NOT_A_PAYMENT);
}
