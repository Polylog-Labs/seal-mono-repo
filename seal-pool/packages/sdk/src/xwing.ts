/**
 * X-Wing (draft-connolly-cfrg-xwing-kem-11): ML-KEM-768 and X25519 combined with SHA3-256, for
 * every message SEAL encrypts to a public key (docs/protocol/SPEC.md, section 4.5). This module is
 * the only import of the implementation.
 *
 * A stored or derived 32-byte secret is a parent: it is expanded under one label per use and never
 * used as a seed itself. Only parents are stored; an opened key lives in memory.
 */
import { ml_kem768_x25519 } from "@noble/post-quantum/hybrid.js";
import { ml_kem768, type KEMPrepared } from "@noble/post-quantum/ml-kem.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { sha3_256, shake256 } from "@noble/hashes/sha3.js";
import {
  concatBytes,
  hexToBytes,
  randomBytes,
  utf8ToBytes,
} from "@noble/hashes/utils.js";
import { XWING_PUBLIC_KEY_BYTES } from "./paymentAddressFormat.js";

/** X-Wing with every format of SPEC sections 4.3, 16, 19.4 and 19.7. Any other value is rejected. */
export const XWING_SUITE = 0x02;
/** Every parent secret: a viewing secret, an RFQ reply secret. */
export const XWING_SECRET_BYTES = 32;
export { XWING_PUBLIC_KEY_BYTES };
export const XWING_CIPHERTEXT_BYTES = 1120;
const ENCAPSULATION_SEED_BYTES = 64;
/** Where the X25519 half starts in a public key, and in a ciphertext. */
const X25519_OFFSET = 1184;
const KEM_CIPHERTEXT_BYTES = 1088;

/** What a secret's key pair is for. The label separates the keys. */
/** `transfer`: a one-time key a device shows to receive an account from another (apps/web). */
export type XWingUse = "viewing" | "rfq" | "submission" | "transfer";

const SALT = utf8ToBytes("seal.xwing");

/** `HKDF-SHA256(secret, salt = "seal.xwing", info = "seal.xwing|" || label, 32)`. */
export function expandXWingSecret(
  secret: Uint8Array,
  label: XWingUse | "refund",
): Uint8Array {
  if (!(secret instanceof Uint8Array) || secret.length !== XWING_SECRET_BYTES)
    throw new Error("An X-Wing secret is 32 bytes");
  return hkdf(sha256, secret, SALT, utf8ToBytes(`seal.xwing|${label}`), 32);
}

/** The 1,216-byte public key of `secret` for `use`. */
export function xwingPublicKey(secret: Uint8Array, use: XWingUse): Uint8Array {
  const seed = expandXWingSecret(secret, use);
  try {
    // `getPublicKey` wipes its copy of the seed; `keygen` returns it.
    return ml_kem768_x25519.getPublicKey(seed);
  } finally {
    seed.fill(0);
  }
}

/** `\.//^\`, the draft's combiner label. */
const COMBINER_LABEL = Uint8Array.of(0x5c, 0x2e, 0x2f, 0x2f, 0x5e, 0x5c);
/** RFC 8410 PKCS #8 for a raw X25519 private key, the only form WebCrypto imports one in. */
const X25519_PKCS8 = hexToBytes("302e020100300506032b656e04220420");

/**
 * The X25519 private key in WebCrypto, where the platform has it: several times faster than
 * JavaScript. Undefined where it does not; noble then does every exchange.
 */
async function importX25519(secret: Uint8Array): Promise<CryptoKey | undefined> {
  const pkcs8 = concatBytes(X25519_PKCS8, secret);
  try {
    return await globalThis.crypto.subtle.importKey(
      "pkcs8",
      pkcs8 as Uint8Array<ArrayBuffer>,
      { name: "X25519" },
      false,
      ["deriveBits"],
    );
  } catch {
    return undefined;
  } finally {
    pkcs8.fill(0);
  }
}

async function webX25519(
  key: CryptoKey,
  ciphertext: Uint8Array,
): Promise<Uint8Array | undefined> {
  try {
    const { subtle } = globalThis.crypto;
    const peer = await subtle.importKey(
      "raw",
      Uint8Array.from(ciphertext),
      { name: "X25519" },
      false,
      [],
    );
    return new Uint8Array(
      await subtle.deriveBits({ name: "X25519", public: peer }, key, 256),
    );
  } catch {
    // An all-zero result among others. The caller's noble exchange decides what it was.
    return undefined;
  }
}

/**
 * An X-Wing seed expanded once, to open many ciphertexts. `XWingKey` is the one to use: this takes
 * the seed itself, so the draft's own vectors can check it. Not exported from the package.
 *
 * ML-KEM runs whole, re-encryption and implicit rejection included: noble's `prepare` only keeps the
 * public matrix and key hash, which are the same for every ciphertext.
 */
export class XWingSeedKey {
  readonly #publicKey: Uint8Array;
  readonly #kem: KEMPrepared;
  readonly #kemSecret: Uint8Array;
  readonly #ecSecret: Uint8Array;
  #ecKey: Promise<CryptoKey | undefined> | undefined;
  #closed = false;
  constructor(seed: Uint8Array) {
    const expanded = shake256(seed, { dkLen: 96 });
    const kemSeed = expanded.slice(0, 64);
    const { publicKey, secretKey } = ml_kem768.keygen(kemSeed);
    this.#kem = ml_kem768.prepare(publicKey);
    this.#kemSecret = secretKey;
    this.#ecSecret = expanded.slice(64);
    this.#publicKey = concatBytes(publicKey, x25519.getPublicKey(this.#ecSecret));
    expanded.fill(0);
    kemSeed.fill(0);
  }
  /** A copy: the key's own never changes. */
  get publicKey(): Uint8Array {
    return this.#publicKey.slice();
  }
  /**
   * The shared secret, or undefined when the X25519 half gives an all-zero result: an ordinary
   * non-match. Succeeding means nothing: a changed ciphertext, or another receiver's, gives an
   * unrelated secret.
   */
  async decapsulate(ciphertext: Uint8Array): Promise<Uint8Array | undefined> {
    this.#open();
    if (ciphertext.length !== XWING_CIPHERTEXT_BYTES)
      throw new Error("An X-Wing ciphertext is 1,120 bytes");
    const ecCiphertext = ciphertext.slice(KEM_CIPHERTEXT_BYTES);
    const kemShared = this.#kem.decapsulate(
      ciphertext.subarray(0, KEM_CIPHERTEXT_BYTES),
      this.#kemSecret,
    );
    let ecShared: Uint8Array | undefined, preimage: Uint8Array | undefined;
    try {
      this.#ecKey ??= importX25519(this.#ecSecret);
      const key = await this.#ecKey;
      if (key) ecShared = await webX25519(key, ecCiphertext);
      this.#open();
      if (!ecShared || ecShared.every((byte) => byte === 0)) {
        try {
          ecShared = x25519.getSharedSecret(this.#ecSecret, ecCiphertext);
        } catch {
          return undefined; // Noble throws on an all-zero result.
        }
      }
      preimage = concatBytes(
        kemShared,
        ecShared,
        ecCiphertext,
        this.#publicKey.subarray(X25519_OFFSET),
        COMBINER_LABEL,
      );
      return sha3_256(preimage);
    } finally {
      kemShared.fill(0);
      ecShared?.fill(0);
      preimage?.fill(0);
    }
  }
  #open(): void {
    if (this.#closed) throw new Error("This X-Wing key was closed");
  }
  /** Wipes the expanded key. A WebCrypto key can only be dropped; it is not extractable. */
  close(): void {
    this.#closed = true;
    this.#kemSecret.fill(0);
    this.#ecSecret.fill(0);
    this.#kem.clean();
    this.#ecKey = undefined;
  }
}

/** A secret's key pair, held in memory to open many messages. Never stored or sent. */
export class XWingKey extends XWingSeedKey {
  constructor(secret: Uint8Array, use: XWingUse) {
    const seed = expandXWingSecret(secret, use);
    super(seed);
    seed.fill(0);
  }
}

/** Whether the X25519 half is below 2^255 - 19, little-endian, with its top bit clear. */
function canonicalX25519(publicKey: Uint8Array): boolean {
  const u = publicKey.subarray(X25519_OFFSET);
  if (u[31] !== 0x7f) return u[31] < 0x7f;
  return u[0] < 0xed || u.subarray(1, 31).some((byte) => byte !== 0xff);
}

/**
 * The key check of SPEC section 4.5, for every place that parses a public key: its length, the
 * ML-KEM modulus check, and an X25519 half that is canonical and not of low order. Any scalar gives
 * the same low-order answer, so one trial encapsulation decides.
 */
export function isXWingPublicKey(value: unknown): value is Uint8Array {
  if (
    !(value instanceof Uint8Array) ||
    value.length !== XWING_PUBLIC_KEY_BYTES ||
    !canonicalX25519(value)
  )
    return false;
  try {
    const { sharedSecret } = ml_kem768_x25519.encapsulate(
      value,
      new Uint8Array(ENCAPSULATION_SEED_BYTES).fill(1),
    );
    sharedSecret.fill(0);
    return true;
  } catch {
    return false;
  }
}

/** A public key from `prefix` and exactly 2,432 lowercase hex digits, checked. */
export function parseXWingPublicKey(value: unknown, prefix: "" | "0x"): Uint8Array {
  if (
    typeof value === "string" &&
    value.startsWith(prefix) &&
    /^[0-9a-f]{2432}$/.test(value.slice(prefix.length))
  ) {
    const key = hexToBytes(value.slice(prefix.length));
    if (isXWingPublicKey(key)) return key;
  }
  throw new Error("Invalid X-Wing public key");
}

/** A fresh shared secret for `publicKey`, and the ciphertext that carries it. */
export function encapsulateXWing(
  publicKey: Uint8Array,
  random: (length: number) => Uint8Array = randomBytes,
): { ciphertext: Uint8Array; shared: Uint8Array } {
  if (
    !(publicKey instanceof Uint8Array) ||
    publicKey.length !== XWING_PUBLIC_KEY_BYTES ||
    !canonicalX25519(publicKey)
  )
    throw new Error("Invalid X-Wing public key");
  const seed = random(ENCAPSULATION_SEED_BYTES);
  if (!(seed instanceof Uint8Array) || seed.length !== ENCAPSULATION_SEED_BYTES)
    throw new Error("Invalid random source");
  try {
    const { cipherText, sharedSecret } = ml_kem768_x25519.encapsulate(publicKey, seed);
    return { ciphertext: cipherText, shared: sharedSecret };
  } catch {
    throw new Error("Invalid X-Wing public key");
  } finally {
    seed.fill(0);
  }
}
