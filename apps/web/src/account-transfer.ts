/**
 * An account moved between two SEAL apps by QR codes, with no network: a Mac to an iPhone, or back.
 * Each code is a frame of `address-qr.ts` (shown in turn, read in any order).
 *
 * 1. The receiving device makes a one-time X-Wing key (`TransferReceiver`) and shows its offer:
 *      offer = "SAO2" ‖ public key (1,216 bytes)                       (5 frames)
 *    and a check code: SHA-256("seal.transfer.check" ‖ public key) mod 10^20, as 20 digits.
 * 2. The sending device scans the offer, shows the same check code, and the person confirms every
 *    group matches. Anyone who sees the code can search for another key with the same one, so it is
 *    long enough (about 66 bits) that none is found: six digits took minutes.
 * 3. The sender encrypts the account to that key and shows the package:
 *      package   = "SAP1" ‖ X-Wing ciphertext (1,120) ‖ nonce (12) ‖ AES-256-GCM ciphertext
 *      key       = HKDF-SHA256(shared, salt "seal.transfer", info "seal.transfer|v1", 32)
 *      AAD       = "SAP1" ‖ SHA-256(public key)
 *      plaintext = raw DEFLATE of UTF-8 JSON {format: "seal-account-transfer", version: 1,
 *                  root: base64 of the words' 32 bytes, document: the account document}
 * 4. The receiver scans the package, opens it with its key, and restores from the words and the
 *    document as it would from the recovery words and an account file. Its key is then dropped.
 *
 * Whoever films the codes gets the offer and a package only the receiver's one-time key opens. The
 * key never leaves the receiving device and lives only while its screen waits for the package.
 */
import {
  XWING_CIPHERTEXT_BYTES,
  XWING_PUBLIC_KEY_BYTES,
  XWingKey,
  encapsulateXWing,
  isXWingPublicKey,
} from "@seal-pool/sdk/stark";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, concatBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { MAX_FRAME_BYTES, FRAME_HEADER_BYTES } from "./address-qr";
import { MAX_ACCOUNT_BYTES, type Json } from "./account-codec";
import { phraseFromEntropy } from "./account-root";
import { en } from "../../shared/i18n/core";

// SAO1 offers had a six-digit check code. The tag keeps two versions from showing different codes.
const OFFER = utf8ToBytes("SAO2");
const PACKAGE = utf8ToBytes("SAP1");
const NONCE_BYTES = 12;
const FORMAT = "seal-account-transfer";
/** The most a package can be: 255 frames of the QR format. */
export const MAX_PACKAGE_BYTES = 255 * (MAX_FRAME_BYTES - FRAME_HEADER_BYTES);

export class TransferTooLargeError extends Error {
  constructor() {
    super(
      en(
        "This account is too large to move by QR codes. Move it with its account file instead.",
      ),
    );
    this.name = "TransferTooLargeError";
  }
}

const NOT_AN_OFFER = en(
  "These QR codes aren’t SEAL’s “receive an account” codes. On the other device, choose Receive from another device.",
);
const NOT_A_PACKAGE = en(
  "These QR codes aren’t an account from SEAL. On the other device, choose Share to another device.",
);

/** The 20 digits both screens show, as five groups of four. */
export function checkCode(publicKey: Uint8Array): string {
  const digest = sha256(
    concatBytes(utf8ToBytes("seal.transfer.check"), publicKey),
  );
  // All 256 bits reduced, so the modulo bias is negligible.
  const digits = (BigInt(`0x${bytesToHex(digest)}`) % 10n ** 20n)
    .toString()
    .padStart(20, "0");
  return digits.match(/.{4}/g)!.join(" ");
}

/** The receiving side: a one-time key, its offer, and the opening of what is sent to it. */
export class TransferReceiver {
  readonly #key: XWingKey;
  readonly publicKey: Uint8Array;
  constructor() {
    const secret = crypto.getRandomValues(new Uint8Array(32));
    try {
      this.#key = new XWingKey(secret, "transfer");
    } finally {
      secret.fill(0);
    }
    this.publicKey = this.#key.publicKey;
  }
  /** The offer's bytes, for its QR codes. */
  get offer(): Uint8Array {
    return concatBytes(OFFER, this.publicKey);
  }
  get check(): string {
    return checkCode(this.publicKey);
  }
  /** The account a package carries: its recovery words and its account document. */
  async open(payload: Uint8Array): Promise<{ phrase: string; document: Json }> {
    const head = PACKAGE.length;
    if (
      payload.length <= head + XWING_CIPHERTEXT_BYTES + NONCE_BYTES + 16 ||
      !startsWith(payload, PACKAGE)
    )
      throw new Error(NOT_A_PACKAGE);
    const encapsulated = payload.slice(head, head + XWING_CIPHERTEXT_BYTES);
    const nonce = payload.slice(
      head + XWING_CIPHERTEXT_BYTES,
      head + XWING_CIPHERTEXT_BYTES + NONCE_BYTES,
    );
    const sealed = payload.slice(head + XWING_CIPHERTEXT_BYTES + NONCE_BYTES);
    const shared = await this.#key.decapsulate(encapsulated);
    if (!shared) throw new Error(wrongReceiver());
    let compressed: ArrayBuffer;
    try {
      compressed = await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: nonce,
          additionalData: aad(this.publicKey),
        },
        await aesKey(shared),
        sealed,
      );
    } catch {
      throw new Error(wrongReceiver());
    } finally {
      shared.fill(0);
    }
    const body = JSON.parse(
      new TextDecoder().decode(await inflate(new Uint8Array(compressed))),
    ) as Record<string, unknown>;
    if (
      body?.format !== FORMAT ||
      body.version !== 1 ||
      typeof body.root !== "string" ||
      !body.document ||
      typeof body.document !== "object"
    )
      throw new Error(NOT_A_PACKAGE);
    const root = Uint8Array.from(atob(body.root), (c) => c.charCodeAt(0));
    if (root.length !== 32) throw new Error(NOT_A_PACKAGE);
    try {
      return {
        phrase: phraseFromEntropy(root),
        document: body.document as Json,
      };
    } finally {
      root.fill(0);
    }
  }
  close() {
    this.#key.close();
  }
}

const wrongReceiver = () =>
  en(
    "These codes were made for another screen. On the other device, scan this one’s codes again.",
  );

/** The public key in a scanned offer, and its check code. */
export function readOffer(payload: Uint8Array): {
  publicKey: Uint8Array;
  check: string;
} {
  const publicKey = payload.slice(OFFER.length);
  if (
    payload.length !== OFFER.length + XWING_PUBLIC_KEY_BYTES ||
    !startsWith(payload, OFFER) ||
    !isXWingPublicKey(publicKey)
  )
    throw new Error(NOT_AN_OFFER);
  return { publicKey, check: checkCode(publicKey) };
}

/** The package that carries an account to the device that showed `publicKey`. */
export async function sealTransfer(
  publicKey: Uint8Array,
  root: Uint8Array,
  document: Json,
): Promise<Uint8Array> {
  if (root.length !== 32) throw new Error("An account root is 32 bytes");
  const plain = utf8ToBytes(
    JSON.stringify({
      format: FORMAT,
      version: 1,
      root: btoa(String.fromCharCode(...root)),
      document,
    }),
  );
  let compressed: Uint8Array;
  try {
    compressed = await deflate(plain);
  } finally {
    plain.fill(0);
  }
  const { ciphertext, shared } = encapsulateXWing(publicKey);
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  let sealed: ArrayBuffer;
  try {
    sealed = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce, additionalData: aad(publicKey) },
      await aesKey(shared),
      compressed as Uint8Array<ArrayBuffer>,
    );
  } finally {
    shared.fill(0);
    compressed.fill(0);
  }
  const payload = concatBytes(
    PACKAGE,
    ciphertext,
    nonce,
    new Uint8Array(sealed),
  );
  if (payload.length > MAX_PACKAGE_BYTES) throw new TransferTooLargeError();
  return payload;
}

const startsWith = (bytes: Uint8Array, head: Uint8Array) =>
  head.every((byte, at) => bytes[at] === byte);

const aad = (publicKey: Uint8Array) =>
  new Uint8Array(concatBytes(PACKAGE, sha256(publicKey)));

function aesKey(shared: Uint8Array) {
  const raw = new Uint8Array(
    hkdf(
      sha256,
      shared,
      utf8ToBytes("seal.transfer"),
      utf8ToBytes("seal.transfer|v1"),
      32,
    ),
  );
  return crypto.subtle
    .importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"])
    .finally(() => raw.fill(0));
}

async function deflate(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart])
    .stream()
    .pipeThrough(new CompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Inflates at most an account file's size: a package can't make this device hold more. */
async function inflate(bytes: Uint8Array): Promise<Uint8Array> {
  const reader = new Blob([bytes as BlobPart])
    .stream()
    .pipeThrough(new DecompressionStream("deflate-raw"))
    .getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_ACCOUNT_BYTES) {
      await reader.cancel();
      throw new Error(NOT_A_PACKAGE);
    }
    chunks.push(value);
  }
  return concatBytes(...chunks);
}
