// SPDX-License-Identifier: MIT
// A SealPool action's off-chain X-Wing envelope and on-chain symmetric recovery hint
// (docs/SPEC.md §4.13). The proof binds keccak256(envelope) and the hint.
//
// Adapted from seal-pool-mono@f5e718a (MIT, Polylog Labs):
// * `seal-pool/packages/sdk/src/xwing.ts`: the X-Wing seed expansion `XWingSeed(secret, use)`;
// * `seal-pool/packages/sdk/src/multiAssetPayload.ts` and docs/protocol/SPEC.md §16.2–16.3: the
//   1,502-byte hybrid envelope (format 0x02), its keys and key commitment, the 321-byte plaintext;
// * `seal-pool/packages/sdk/src/secrets.ts` and docs/protocol/KEYS.md §4: the action hint
//   `0x01 ‖ body` with the HKDF keystream keyed by the recovery key `R`;
// * `seal-pool/packages/sdk/src/root.ts` and docs/protocol/SPEC.md §4.2: the root seed of the
//   24 words and the keys `K(label)` derived from it.
// Changed for this pool: the envelope's note is this pool's (`position`, `shares`, `pre`, salt 0;
// role 3 "direct"); a hint's keystream binds the action's output commitments (`cmOut`), not the
// original statement's ten words, so it has no IV variant. Formats, labels and sizes are otherwise
// unchanged, and the seal-pool-mono vectors check them (test/memo.test.ts).
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { pbkdf2 } from "@noble/hashes/pbkdf2.js";
import { sha256, sha512 } from "@noble/hashes/sha2.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, concatBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { ml_kem768_x25519 as xwing } from "@noble/post-quantum/hybrid.js";

/** The suite byte of X-Wing in seal-pool-mono: the envelope's format byte. */
export const SUITE = 0x02;
export const CIPHERTEXT_BYTES = 1120;
export const PUBLIC_KEY_BYTES = 1216;
export const NONCE_BYTES = 12;
export const PLAINTEXT_BYTES = 321;
const TAG_BYTES = 16;
const HEADER_BYTES = 1 + CIPHERTEXT_BYTES + NONCE_BYTES + 32; // format, ct, nonce, commitment
/** A sealed envelope: 1,502 bytes. */
export const ENVELOPE_BYTES = HEADER_BYTES + PLAINTEXT_BYTES + TAG_BYTES;
/** A recovery hint: `0x01 ‖ 31 bytes`. */
export const HINT_BYTES = 32;
/** The off-chain envelope, 1,502 bytes (seal-client's `MEMO_BYTES`). */
export const MEMO_BYTES = ENVELOPE_BYTES;

/** Role 3 ("direct" in seal-pool-mono): a note the receiver rebuilds from its own `pre`. */
export const ROLE_NOTE = 3;

const KEY_INFO = utf8ToBytes("seal.xwing.payload-key");
const COMMITMENT_INFO = utf8ToBytes("seal.xwing.payload-commitment");

// ------------------------------------------------------------------------------- keys

/** The BIP39 seed of the 24 words (no passphrase): the input of every account key. */
export function rootSeed(phrase: string): Uint8Array {
  return pbkdf2(sha512, utf8ToBytes(phrase.normalize("NFKD")), utf8ToBytes("mnemonic"), {
    c: 2048,
    dkLen: 64,
  });
}

/** `K(label, 32) = HKDF-SHA256(seed, "seal.root", label, 32)`. */
export function rootKey(seed: Uint8Array, label: string): Uint8Array {
  return hkdf(sha256, seed, utf8ToBytes("seal.root"), utf8ToBytes(label), 32);
}

/** The account's viewing secret `vk` and recovery key `R`. */
export function accountKeys(seed: Uint8Array) {
  return {
    viewingSecret: rootKey(seed, "seal.root|xwing"),
    recoveryKey: rootKey(seed, "seal.root|recovery"),
  };
}

/** `XWingSeed(secret, use)`: a 32-byte parent is never itself a seed. */
export function xwingSeed(secret: Uint8Array, use: "viewing"): Uint8Array {
  if (!(secret instanceof Uint8Array) || secret.length !== 32)
    throw new Error("An X-Wing secret is 32 bytes");
  return hkdf(sha256, secret, utf8ToBytes("seal.xwing"), utf8ToBytes(`seal.xwing|${use}`), 32);
}

/** The X-Wing key pair of a viewing secret: the public key goes in the owner's address. */
export function viewingKeyPair(viewingSecret: Uint8Array) {
  return xwing.keygen(xwingSeed(viewingSecret, "viewing"));
}

// --------------------------------------------------------------------------- envelope

// The KEM result belongs to this operation. The caller keeps the seed,
// plaintext and viewing key. Only a copy of the commitment goes on the wire.
function withEnvelopeKeys<T extends Uint8Array | undefined>(
  shared: Uint8Array,
  ct: Uint8Array,
  receiver: Uint8Array,
  use: (key: Uint8Array, commitment: Uint8Array) => T,
): T {
  let key: Uint8Array | undefined;
  let commitment: Uint8Array | undefined;
  try {
    const salt = concatBytes(ct, receiver);
    key = hkdf(sha256, shared, salt, KEY_INFO, 32);
    commitment = hkdf(sha256, shared, salt, COMMITMENT_INFO, 32);
    return use(key, commitment);
  } finally {
    shared.fill(0);
    key?.fill(0);
    commitment?.fill(0);
  }
}

/** Seals a 321-byte plaintext to `receiver` with a 64-byte encapsulation seed and a nonce. */
export function sealEnvelope(
  receiver: Uint8Array,
  plaintext: Uint8Array,
  encapsulationSeed: Uint8Array,
  nonce: Uint8Array,
): Uint8Array {
  if (!(receiver instanceof Uint8Array) || receiver.length !== PUBLIC_KEY_BYTES)
    throw new Error("receiver key size");
  // X25519 decodes more than one encoding of a coordinate. The SEAL
  // address format requires the little-endian value to be below 2^255 - 19.
  const u = receiver.subarray(PUBLIC_KEY_BYTES - 32);
  if (u[31] > 0x7f || (u[31] === 0x7f && u[0] >= 0xed && u.subarray(1, 31).every((b) => b === 0xff)))
    throw new Error("non-canonical receiver key");
  if (!(encapsulationSeed instanceof Uint8Array) || encapsulationSeed.length !== 64)
    throw new Error("encapsulation seed size");
  if (plaintext.length !== PLAINTEXT_BYTES) throw new Error("plaintext size");
  if (nonce.length !== NONCE_BYTES) throw new Error("nonce size");
  const { cipherText, sharedSecret } = xwing.encapsulate(receiver, encapsulationSeed);
  return withEnvelopeKeys(sharedSecret, cipherText, receiver, (key, commitment) => {
    const header = concatBytes(Uint8Array.of(SUITE), cipherText, nonce, commitment);
    return concatBytes(header, chacha20poly1305(key, nonce, header).encrypt(plaintext));
  });
}

/**
 * The plaintext, or undefined: another format or size, another receiver (key commitment), or
 * altered bytes (AEAD). A match is a hint, not a proof: the caller rebuilds the note and finds
 * its commitment on chain.
 */
export function openEnvelope(
  receiver: Uint8Array,
  secretKey: Uint8Array,
  envelope: Uint8Array,
): Uint8Array | undefined {
  if (envelope.length !== ENVELOPE_BYTES || envelope[0] !== SUITE) return undefined;
  const ct = envelope.subarray(1, 1 + CIPHERTEXT_BYTES);
  const nonce = envelope.subarray(1 + CIPHERTEXT_BYTES, 1 + CIPHERTEXT_BYTES + NONCE_BYTES);
  const got = envelope.subarray(HEADER_BYTES - 32, HEADER_BYTES);
  let shared: Uint8Array;
  try {
    shared = xwing.decapsulate(ct, secretKey);
  } catch {
    return undefined; // a low-order key share: an ordinary non-match
  }
  return withEnvelopeKeys(shared, ct, receiver, (key, commitment) => {
    let diff = 0;
    for (let i = 0; i < 32; i++) diff |= commitment[i] ^ got[i];
    if (diff !== 0) return undefined;
    try {
      return chacha20poly1305(key, nonce, envelope.subarray(0, HEADER_BYTES)).decrypt(
        envelope.subarray(HEADER_BYTES),
      );
    } catch {
      return undefined;
    }
  });
}

/** A 32-byte big-endian word. */
export function word(value: bigint): Uint8Array {
  if (value < 0n || value >= 1n << 256n) throw new RangeError("uint256");
  return Uint8Array.from(value.toString(16).padStart(64, "0").match(/../g)!, (x) =>
    parseInt(x, 16),
  );
}

/** Role 5 ("pending"): a pending note to the receiver's key with its `refundPk` and `rho`. */
export const ROLE_PENDING = 5;
const FIELD_ORDER = 0x7f000001;
const RHO_ELEMENTS = 7;
const PENDING_BODY_BYTES = 1 + 4 * 32 + 32 + 4 * RHO_ELEMENTS;
/** Role 6 ("direct to key"): an ordinary note to `out(TAG_PRE ‖ pk ‖ blind)` with the receiver's
 * own `pk` and a blind its sender drew, which the memo carries. */
export const ROLE_DIRECT = 6;
const BLIND_ELEMENTS = 7;
const DIRECT_BODY_BYTES = 1 + 4 * 32 + 4 * BLIND_ELEMENTS;

/** What a pending note's memo adds: the sender's refund key (0x hex, eight big-endian field
 * elements) and the note's `rho`. */
export interface PendingSecret {
  refundPk: string;
  rho: number[];
}

/** The fields of a note sealed in an envelope, in seal-pool-mono's word order. A role-3 note has
 * `salt`; a role-5 note has `pending` in its place, a role-6 note `blind`. */
export interface SealedNote {
  scope: bigint;
  position: bigint;
  value: bigint;
  precommitment: bigint;
  salt: bigint;
  pending?: PendingSecret;
  blind?: number[];
}

const fromHex = (s: string) =>
  Uint8Array.from((s.startsWith("0x") ? s.slice(2) : s).match(/../g) ?? [], (x) => parseInt(x, 16));

/** The big-endian 32-bit limbs of `bytes`, or undefined when one is not a field element. */
function readLimbs(bytes: Uint8Array): number[] | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const xs = Array.from({ length: bytes.length / 4 }, (_, i) => view.getUint32(4 * i));
  return xs.every((x) => x < FIELD_ORDER) ? xs : undefined;
}

/** Role 3: `0x03 ‖ scope ‖ position ‖ value ‖ precommitment ‖ salt ‖ padding`; role 5, with
 * `note.pending`: `0x05 ‖ scope ‖ position ‖ value ‖ precommitment ‖ refundPk ‖ rho ‖ padding`;
 * role 6, with `note.blind`: `0x06 ‖ scope ‖ position ‖ value ‖ precommitment ‖ blind ‖ padding`. */
export function notePlaintext(note: SealedNote, padding: Uint8Array) {
  const words = [note.scope, note.position, note.value, note.precommitment];
  let body: Uint8Array;
  if (note.pending) {
    const refundPk = fromHex(note.pending.refundPk);
    const rho = note.pending.rho;
    if (refundPk.length !== 32 || !readLimbs(refundPk)) throw new RangeError("refundPk");
    if (rho.length !== RHO_ELEMENTS || rho.some((x) => !Number.isInteger(x) || x < 0 || x >= FIELD_ORDER))
      throw new RangeError("rho");
    const limbs = new Uint8Array(4 * RHO_ELEMENTS);
    rho.forEach((x, i) => new DataView(limbs.buffer).setUint32(4 * i, x));
    body = concatBytes(Uint8Array.of(ROLE_PENDING), ...words.map(word), refundPk, limbs);
  } else if (note.blind) {
    const blind = note.blind;
    if (blind.length !== BLIND_ELEMENTS || blind.some((x) => !Number.isInteger(x) || x < 0 || x >= FIELD_ORDER))
      throw new RangeError("blind");
    const limbs = new Uint8Array(4 * BLIND_ELEMENTS);
    blind.forEach((x, i) => new DataView(limbs.buffer).setUint32(4 * i, x));
    body = concatBytes(Uint8Array.of(ROLE_DIRECT), ...words.map(word), limbs);
  } else body = concatBytes(Uint8Array.of(ROLE_NOTE), ...[...words, note.salt].map(word));
  if (body.length + padding.length !== PLAINTEXT_BYTES) throw new Error("padding size");
  return concatBytes(body, padding);
}

/** Reads a role-3, role-5 or role-6 plaintext back, or undefined for another role or a limb that is not a
 * field element. */
export function readNote(plaintext: Uint8Array): SealedNote | undefined {
  if (plaintext.length !== PLAINTEXT_BYTES) return undefined;
  const role = plaintext[0];
  if (role !== ROLE_NOTE && role !== ROLE_PENDING && role !== ROLE_DIRECT) return undefined;
  const w = (i: number) => BigInt(`0x${bytesToHex(plaintext.subarray(1 + 32 * i, 33 + 32 * i))}`);
  const note = { scope: w(0), position: w(1), value: w(2), precommitment: w(3) };
  if (role === ROLE_NOTE) return { ...note, salt: w(4) };
  if (role === ROLE_DIRECT) {
    const blind = readLimbs(plaintext.subarray(129, DIRECT_BODY_BYTES));
    return blind ? { ...note, salt: 0n, blind } : undefined;
  }
  const refundPk = plaintext.subarray(129, 161);
  const rho = readLimbs(plaintext.subarray(161, PENDING_BODY_BYTES));
  if (!readLimbs(refundPk) || !rho) return undefined;
  return { ...note, salt: 0n, pending: { refundPk: `0x${bytesToHex(refundPk)}`, rho } };
}

/** This pool's note scope: `keccak256(chainId ‖ pool)` as a word (SPEC §4.13). */
export function scopeOf(chainId: bigint, pool: string): bigint {
  return BigInt(`0x${bytesToHex(keccak_256(concatBytes(word(chainId), word(BigInt(pool)))))}`);
}

// ------------------------------------------------------------------------------ hint

export const HINT_FORMAT = 0x01;
const BODY_BYTES = 31;
const CHECK_BYTES = 3;
/** Frozen operation codes (KEYS.md §4) of the actions of this pool (SPEC §4.13), and 0x0c for a
 * consolidation. */
export const OPS = {
  withdraw: 1,
  transfer: 2,
  direct: 3,
  split: 4,
  refund: 5,
  intent: 6,
  conversion: 8,
  rfq: 9,
  consolidate: 12,
} as const;
export type Op = keyof typeof OPS;
const NAMES = new Map<number, Op>(Object.entries(OPS).map(([k, v]) => [v, k as Op]));

function keystream(
  recoveryKey: Uint8Array,
  chainId: bigint,
  pool: string,
  nullifier: Uint8Array,
  outputs: Uint8Array[],
) {
  const digest = bytesToHex(keccak_256(concatBytes(...outputs)));
  const info = `seal.hint|action|${chainId}|${pool.toLowerCase()}|a:${bytesToHex(nullifier)}|${digest}`;
  return hkdf(sha256, recoveryKey, utf8ToBytes("seal.hint"), utf8ToBytes(info), BODY_BYTES);
}

function valueBytes(v: bigint): Uint8Array {
  if (v < 0n) throw new RangeError("negative");
  if (v === 0n) return new Uint8Array(0);
  const h = v.toString(16);
  return Uint8Array.from((h.length % 2 ? `0${h}` : h).match(/../g)!, (x) => parseInt(x, 16));
}

/**
 * An action's hint: `0x01 ‖ (op ‖ len(a) << 4 | len(b) ‖ a ‖ b ‖ zeros) XOR HKDF(R, "seal.hint",
 * "seal.hint|action|<chain>|<pool>|a:<first nullifier>|<keccak256(cmOut words)>", 31)`.
 * `a` and `b` are the values the owner keeps (e.g. its change), minimal big-endian, 15 bytes
 * at most and 26 together, so at least 3 zero check bytes end the plaintext. A direct payment's
 * `b` (kept for history) is dropped when both do not fit.
 */
export function actionHint(
  recoveryKey: Uint8Array,
  chainId: bigint,
  pool: string,
  nullifier: Uint8Array,
  outputs: Uint8Array[],
  op: Op,
  a: bigint,
  b = 0n,
): Uint8Array {
  const va = valueBytes(a);
  let vb = valueBytes(b);
  if (op === "direct" && va.length + vb.length > BODY_BYTES - 2 - CHECK_BYTES) vb = new Uint8Array(0);
  if (va.length > 15 || vb.length > 15 || va.length + vb.length > BODY_BYTES - 2 - CHECK_BYTES)
    throw new RangeError("values too large for one hint");
  const plain = new Uint8Array(BODY_BYTES);
  plain[0] = OPS[op];
  plain[1] = (va.length << 4) | vb.length;
  plain.set(va, 2);
  plain.set(vb, 2 + va.length);
  const s = keystream(recoveryKey, chainId, pool, nullifier, outputs);
  return concatBytes(Uint8Array.of(HINT_FORMAT), plain.map((x, i) => x ^ s[i]));
}

/** Opens a hint with the action's first spent nullifier and its outputs; undefined if the
 * check fails (a wrong key or action passes with probability below 2^-24). */
export function openActionHint(
  recoveryKey: Uint8Array,
  chainId: bigint,
  pool: string,
  nullifier: Uint8Array,
  outputs: Uint8Array[],
  hint: Uint8Array,
): { op: Op; a: bigint; b: bigint } | undefined {
  if (hint.length !== HINT_BYTES || hint[0] !== HINT_FORMAT) return undefined;
  const s = keystream(recoveryKey, chainId, pool, nullifier, outputs);
  const plain = hint.subarray(1).map((x, i) => x ^ s[i]);
  const op = NAMES.get(plain[0]);
  const la = plain[1] >> 4,
    lb = plain[1] & 15;
  if (!op || la + lb > BODY_BYTES - 2 - CHECK_BYTES) return undefined;
  for (let i = 2 + la + lb; i < BODY_BYTES; i++) if (plain[i] !== 0) return undefined;
  if ((la && plain[2] === 0) || (lb && plain[2 + la] === 0)) return undefined;
  const read = (at: number, n: number) =>
    n ? BigInt(`0x${bytesToHex(plain.subarray(at, at + n))}`) : 0n;
  return { op, a: read(2, la), b: read(2 + la, lb) };
}

// ------------------------------------------------------------------------------ memo

/** The off-chain envelope, its bound hash, and the action hint for the pool. */
export function memoOf(envelope: Uint8Array, hint: Uint8Array) {
  if (envelope.length !== ENVELOPE_BYTES || hint.length !== HINT_BYTES)
    throw new Error("memo parts");
  const memo = Uint8Array.from(envelope);
  return { memo, memoHash: keccak_256(memo), hint: Uint8Array.from(hint) };
}
