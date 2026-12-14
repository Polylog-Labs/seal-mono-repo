// SPDX-License-Identifier: MIT
/**
 * A SealPool action's off-chain X-Wing envelope and on-chain symmetric recovery hints
 * (docs/hash-based/SPEC.md §4.13): `clients/memo` merged into the SDK (MIGRATION §10.2). The proof
 * binds `keccak256(envelope)` and the action hint; a deposit carries its deposit hint.
 *
 * The formats are `clients/memo`'s byte for byte, and the same vectors check them
 * (`test/stark/memo.test.ts`: `clients/memo/vectors/xwing-vectors.json` and seal-core's
 * `sdk-vectors.json`). Only key derivations and symmetric or X-Wing cryptography live here: every
 * Poseidon1 value comes from the prover's helpers (`types.ts`).
 */
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { pbkdf2 } from "@noble/hashes/pbkdf2.js";
import { sha256, sha512 } from "@noble/hashes/sha2.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import {
  bytesToHex,
  concatBytes,
  hexToBytes,
  randomBytes,
  utf8ToBytes,
} from "@noble/hashes/utils.js";
import { ml_kem768_x25519 as xwing } from "@noble/post-quantum/hybrid.js";
import {
  XWING_CIPHERTEXT_BYTES,
  XWING_PUBLIC_KEY_BYTES,
  XWING_SUITE,
  encapsulateXWing,
  expandXWingSecret,
} from "../xwing.js";

/** The suite byte of X-Wing: the envelope's format byte. */
export const SUITE = XWING_SUITE;
export const CIPHERTEXT_BYTES = XWING_CIPHERTEXT_BYTES;
export const PUBLIC_KEY_BYTES = XWING_PUBLIC_KEY_BYTES;
export const NONCE_BYTES = 12;
export const PLAINTEXT_BYTES = 321;
const TAG_BYTES = 16;
const HEADER_BYTES = 1 + CIPHERTEXT_BYTES + NONCE_BYTES + 32;
/** A sealed envelope: 1,502 bytes. */
export const ENVELOPE_BYTES = HEADER_BYTES + PLAINTEXT_BYTES + TAG_BYTES;
/** A recovery hint: `format ‖ 31 bytes`. */
export const HINT_BYTES = 32;
/** The off-chain memo, 1,502 bytes (seal-client's `MEMO_BYTES`). */
export const MEMO_BYTES = ENVELOPE_BYTES;
/** Role 3 ("direct"): a note the receiver rebuilds from the `pre` it handed out. */
export const ROLE_NOTE = 3;
/**
 * Role 5 ("pending"): a pending note to the receiver's key (SPEC §1.7). It also carries the
 * note's `refundPk` and `rho`, so the receiver rebuilds `pendPre` with its own key and claims the
 * payment without its file.
 */
export const ROLE_PENDING = 5;
/**
 * Role 6 ("direct to key"): an ordinary note to `out(TAG_PRE ‖ pk ‖ blind)` with the receiver's own
 * `pk` and a blind the sender drew for this payment. It carries the blind, so the receiver rebuilds
 * the precommitment and spends the note. Equal payments to one address get unrelated `cm`s.
 */
export const ROLE_DIRECT = 6;
/** KoalaBear's modulus: every field element a memo carries is below it. */
const FIELD_ORDER = 0x7f000001;
/** The field elements of a pending note's `rho` (SPEC §1.7). */
export const RHO_ELEMENTS = 7;
/** The field elements of a note's `blind` (SPEC §1.4). */
export const BLIND_ELEMENTS = 7;
/** The bytes before a role-3 plaintext's padding: role and five words. */
const NOTE_BODY_BYTES = 1 + 5 * 32;
/** The bytes before a role-5 plaintext's padding: role, four words, `refundPk` and `rho`. */
const PENDING_BODY_BYTES = 1 + 4 * 32 + 32 + 4 * RHO_ELEMENTS;
/** The bytes before a role-6 plaintext's padding: role, four words and `blind`. */
const DIRECT_BODY_BYTES = 1 + 4 * 32 + 4 * BLIND_ELEMENTS;
/** The length of a deposit nonce, in bytes (SPEC §1.2). */
export const DEPOSIT_NONCE_BYTES = 16;

const KEY_INFO = utf8ToBytes("seal.xwing.payload-key");
const COMMITMENT_INFO = utf8ToBytes("seal.xwing.payload-commitment");

const unhex = (s: string) => hexToBytes(s.startsWith("0x") ? s.slice(2) : s);
const hex = (b: Uint8Array) => `0x${bytesToHex(b)}`;

// ------------------------------------------------------------------------------- keys

/**
 * The words as the prover reads them (SPEC §1.2): NFKD, lowercase, split on anything that is not a
 * letter a–z. The prover checks the word list and the checksum.
 */
export function normalizeWords(words: string): string {
  return words
    .normalize("NFKD")
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter(Boolean)
    .join(" ");
}

/** The BIP39 seed of the 24 words (no passphrase): the input of every account key. */
export function rootSeed(phrase: string): Uint8Array {
  return pbkdf2(
    sha512,
    utf8ToBytes(phrase.normalize("NFKD")),
    utf8ToBytes("mnemonic"),
    { c: 2048, dkLen: 64 },
  );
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
  return expandXWingSecret(secret, use);
}

/** The X-Wing key pair of a viewing secret: the public key goes in the owner's address. */
export function viewingKeyPair(viewingSecret: Uint8Array) {
  return xwing.keygen(xwingSeed(viewingSecret, "viewing"));
}

/** Every symmetric key of an account of 24 words (SPEC §1.2), none of which the prover needs. */
export interface WordKeys {
  /** The normalized words: what the prover's helpers and witnesses take. */
  words: string;
  recoveryKey: Uint8Array;
  viewingSecret: Uint8Array;
  viewing: { publicKey: Uint8Array; secretKey: Uint8Array };
  /** `Lk`, root of the payment-link keys. */
  linkKey: Uint8Array;
  /** `D`, root of the deposit-address nonces (§4.12). */
  depositAddressKey: Uint8Array;
}

export function wordKeys(words: string): WordKeys {
  const normalized = normalizeWords(words);
  const seed = rootSeed(normalized);
  try {
    const { viewingSecret, recoveryKey } = accountKeys(seed);
    return {
      words: normalized,
      recoveryKey,
      viewingSecret,
      viewing: viewingKeyPair(viewingSecret),
      linkKey: rootKey(seed, "seal.root|link"),
      depositAddressKey: rootKey(seed, "seal.root|deposit-address"),
    };
  } finally {
    seed.fill(0);
  }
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
  if (plaintext.length !== PLAINTEXT_BYTES) throw new Error("plaintext size");
  if (nonce.length !== NONCE_BYTES) throw new Error("nonce size");
  // The shared writer enforces the address parser's key encoding. It wipes
  // its randomness, so give it a copy even when the caller supplied a Buffer.
  const { ciphertext: cipherText, shared: sharedSecret } = encapsulateXWing(
    receiver,
    (length) => {
      if (
        !(encapsulationSeed instanceof Uint8Array) ||
        encapsulationSeed.length !== length
      )
        throw new Error("encapsulation seed size");
      return new Uint8Array(encapsulationSeed);
    },
  );
  return withEnvelopeKeys(
    sharedSecret,
    cipherText,
    receiver,
    (key, commitment) => {
      const header = concatBytes(
        Uint8Array.of(SUITE),
        cipherText,
        nonce,
        commitment,
      );
      return concatBytes(
        header,
        chacha20poly1305(key, nonce, header).encrypt(plaintext),
      );
    },
  );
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
  if (envelope.length !== ENVELOPE_BYTES || envelope[0] !== SUITE)
    return undefined;
  const ct = envelope.subarray(1, 1 + CIPHERTEXT_BYTES);
  const nonce = envelope.subarray(
    1 + CIPHERTEXT_BYTES,
    1 + CIPHERTEXT_BYTES + NONCE_BYTES,
  );
  const got = envelope.subarray(HEADER_BYTES - 32, HEADER_BYTES);
  let shared: Uint8Array;
  try {
    shared = xwing.decapsulate(ct, secretKey);
  } catch {
    return undefined;
  }
  return withEnvelopeKeys(shared, ct, receiver, (key, commitment) => {
    let diff = 0;
    for (let i = 0; i < 32; i++) diff |= commitment[i] ^ got[i];
    if (diff !== 0) return undefined;
    try {
      return chacha20poly1305(
        key,
        nonce,
        envelope.subarray(0, HEADER_BYTES),
      ).decrypt(envelope.subarray(HEADER_BYTES));
    } catch {
      return undefined;
    }
  });
}

/** A 32-byte big-endian word. */
export function word(value: bigint): Uint8Array {
  if (value < 0n || value >= 1n << 256n) throw new RangeError("uint256");
  return Uint8Array.from(
    value.toString(16).padStart(64, "0").match(/../g)!,
    (x) => parseInt(x, 16),
  );
}

/** What a pending note's memo adds: the sender's refund key and the note's `rho` (SPEC §1.7). */
export interface PendingSecret {
  /** 0x hex, 32 bytes: eight big-endian field elements. */
  refundPk: string;
  rho: number[];
}

/**
 * The fields of a note sealed in an envelope, in seal-pool-mono's word order. A role-3 note has
 * `salt` (0 on this pool); a role-5 note has `pending` in its place, a role-6 note `blind`.
 */
export interface SealedNote {
  scope: bigint;
  position: bigint;
  value: bigint;
  precommitment: bigint;
  salt: bigint;
  pending?: PendingSecret;
  blind?: number[];
}

/** `n` canonical field elements as big-endian 32-bit limbs. */
function limbs(xs: readonly number[], n: number, name: string): Uint8Array {
  if (
    xs.length !== n ||
    xs.some((x) => !Number.isInteger(x) || x < 0 || x >= FIELD_ORDER)
  )
    throw new RangeError(`${name}: ${n} canonical field elements`);
  const out = new Uint8Array(4 * n);
  const view = new DataView(out.buffer);
  xs.forEach((x, i) => view.setUint32(4 * i, x));
  return out;
}

/** The field elements of `bytes`, or undefined when one is not canonical. */
function readLimbs(bytes: Uint8Array): number[] | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const xs = Array.from({ length: bytes.length / 4 }, (_, i) =>
    view.getUint32(4 * i),
  );
  return xs.every((x) => x < FIELD_ORDER) ? xs : undefined;
}

/**
 * The 321-byte plaintext of `note` with `padding`:
 * * role 3: `0x03 ‖ scope ‖ position ‖ value ‖ precommitment ‖ salt ‖ padding` (160 bytes);
 * * role 5, when `note.pending` is set: `0x05 ‖ scope ‖ position ‖ value ‖ precommitment ‖
 *   refundPk ‖ rho ‖ padding` (132 bytes), `refundPk` as eight and `rho` as seven big-endian
 *   32-bit field elements;
 * * role 6, when `note.blind` is set: `0x06 ‖ scope ‖ position ‖ value ‖ precommitment ‖ blind ‖
 *   padding` (164 bytes), `blind` as seven big-endian 32-bit field elements.
 */
export function notePlaintext(note: SealedNote, padding: Uint8Array) {
  const words = [note.scope, note.position, note.value, note.precommitment];
  let body: Uint8Array;
  if (note.pending) {
    const refundPk = unhex(note.pending.refundPk);
    if (refundPk.length !== 32 || !readLimbs(refundPk))
      throw new RangeError("refundPk: 8 canonical field elements");
    body = concatBytes(
      Uint8Array.of(ROLE_PENDING),
      ...words.map(word),
      refundPk,
      limbs(note.pending.rho, RHO_ELEMENTS, "rho"),
    );
  } else if (note.blind)
    body = concatBytes(
      Uint8Array.of(ROLE_DIRECT),
      ...words.map(word),
      limbs(note.blind, BLIND_ELEMENTS, "blind"),
    );
  else
    body = concatBytes(
      Uint8Array.of(ROLE_NOTE),
      ...[...words, note.salt].map(word),
    );
  if (body.length + padding.length !== PLAINTEXT_BYTES)
    throw new Error("padding size");
  return concatBytes(body, padding);
}

/**
 * Reads a role-3, role-5 or role-6 plaintext back, or undefined for another role or a non-canonical
 * field element.
 */
export function readNote(plaintext: Uint8Array): SealedNote | undefined {
  if (plaintext.length !== PLAINTEXT_BYTES) return undefined;
  const role = plaintext[0];
  if (role !== ROLE_NOTE && role !== ROLE_PENDING && role !== ROLE_DIRECT)
    return undefined;
  const w = (i: number) =>
    BigInt(`0x${bytesToHex(plaintext.subarray(1 + 32 * i, 33 + 32 * i))}`);
  const note = {
    scope: w(0),
    position: w(1),
    value: w(2),
    precommitment: w(3),
  };
  if (role === ROLE_NOTE) return { ...note, salt: w(4) };
  if (role === ROLE_DIRECT) {
    const blind = readLimbs(plaintext.subarray(129, DIRECT_BODY_BYTES));
    return blind ? { ...note, salt: 0n, blind } : undefined;
  }
  const refundPk = plaintext.subarray(129, 161);
  const rho = readLimbs(plaintext.subarray(161, PENDING_BODY_BYTES));
  if (!readLimbs(refundPk) || !rho) return undefined;
  return { ...note, salt: 0n, pending: { refundPk: hex(refundPk), rho } };
}

/** This pool's note scope in envelopes: `keccak256(chainId ‖ pool)` as a word (SPEC §4.13). */
export function scopeOf(chainId: bigint, pool: string): bigint {
  return BigInt(
    `0x${bytesToHex(keccak_256(concatBytes(word(chainId), word(BigInt(pool)))))}`,
  );
}

/** Random sources supply fresh buffers to the wallet. The deterministic
 * sealEnvelope API borrows its arguments, so dispose of our copies here. */
function sealWalletMemo(
  receiver: Uint8Array,
  plaintext: Uint8Array,
  random: (length: number) => Uint8Array,
): string {
  let seed: Uint8Array | undefined;
  try {
    seed = random(64);
    return hex(sealEnvelope(receiver, plaintext, seed, random(NONCE_BYTES)));
  } finally {
    seed?.fill(0);
    plaintext.fill(0);
  }
}

/**
 * A memo that carries no note: random plaintext sealed to `receiver` (the account's own viewing
 * key). Every action carries a memo, so the store and the chain cannot tell a payment from the
 * rest. A custom random source must return fresh, disposable buffers.
 */
export function coverMemo(
  receiver: Uint8Array,
  random: (length: number) => Uint8Array = randomBytes,
): string {
  const plaintext = random(PLAINTEXT_BYTES);
  plaintext[0] = 0;
  return sealWalletMemo(receiver, plaintext, random);
}

/**
 * A note as a memo names it. A pending note's memo also carries its `refundPk` and `rho`; a direct
 * payment's, the `blind` its sender drew (role 6).
 */
export interface MemoNote {
  position: string;
  shares: bigint;
  precommitment: string;
  pending?: PendingSecret;
  blind?: number[];
}

// The shared envelope codec also reads historical, full-width words. Only
// this pool passes these values to seal-client's note_commitment helper.
function validPoolNote({ position, value, precommitment, salt }: SealedNote) {
  return (
    position >= 0n &&
    position < 1n << 161n &&
    value >= 0n &&
    value < 1n << 128n &&
    salt === 0n &&
    precommitment >= 0n &&
    precommitment < 1n << 256n &&
    readLimbs(word(precommitment)) !== undefined
  );
}

/**
 * The memo of a note paid to `receiver` (its 1,216-byte viewing key): its position, shares and
 * precommitment, and for a pending note its `refundPk` and `rho` (role 5) or for a direct payment
 * its `blind` (role 6), sealed with fresh
 * randomness. 0x hex, `MEMO_BYTES` long. A custom random source must return
 * fresh, disposable buffers.
 */
export function sealNoteMemo(
  receiver: Uint8Array,
  chainId: bigint,
  pool: string,
  note: MemoNote,
  random: (length: number) => Uint8Array = randomBytes,
): string {
  const fields: SealedNote = {
    scope: scopeOf(chainId, pool),
    position: BigInt(note.position),
    value: note.shares,
    precommitment: BigInt(note.precommitment),
    salt: 0n,
    ...(note.pending ? { pending: note.pending } : {}),
    ...(note.blind ? { blind: note.blind } : {}),
  };
  if (!validPoolNote(fields) || (fields.pending && fields.blind))
    throw new RangeError("Invalid pool note");
  const plaintext = notePlaintext(
    fields,
    random(
      PLAINTEXT_BYTES -
        (note.pending
          ? PENDING_BODY_BYTES
          : note.blind
            ? DIRECT_BODY_BYTES
            : NOTE_BODY_BYTES),
    ),
  );
  return sealWalletMemo(receiver, plaintext, random);
}

/** A memo's note for this viewing key and pool, or undefined. */
export function openNoteMemo(
  viewing: { publicKey: Uint8Array; secretKey: Uint8Array },
  chainId: bigint,
  pool: string,
  memo: string | Uint8Array,
): MemoNote | undefined {
  if (typeof memo === "string") {
    const digits = memo.startsWith("0x") ? memo.slice(2) : memo;
    if (digits.length !== 2 * MEMO_BYTES || !/^[0-9a-fA-F]+$/.test(digits))
      return undefined;
  } else if (!(memo instanceof Uint8Array)) return undefined;
  const bytes = typeof memo === "string" ? unhex(memo) : memo;
  const plaintext = openEnvelope(viewing.publicKey, viewing.secretKey, bytes);
  if (!plaintext) return undefined;
  let note: SealedNote | undefined;
  try {
    note = readNote(plaintext);
  } finally {
    plaintext.fill(0);
  }
  if (!note || note.scope !== scopeOf(chainId, pool) || !validPoolNote(note))
    return undefined;
  return {
    position: `0x${note.position.toString(16).padStart(64, "0")}`,
    shares: note.value,
    precommitment: `0x${note.precommitment.toString(16).padStart(64, "0")}`,
    ...(note.pending ? { pending: note.pending } : {}),
    ...(note.blind ? { blind: note.blind } : {}),
  };
}

/**
 * A fresh `blind` for a direct payment (SPEC §1.4): seven field elements from OS randomness, each
 * a big-endian 32-bit word with its top bit dropped, kept when below p.
 */
export function randomBlind(
  random: (length: number) => Uint8Array = randomBytes,
): number[] {
  const out: number[] = [];
  while (out.length < BLIND_ELEMENTS) {
    const bytes = random(4 * BLIND_ELEMENTS);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0; i < bytes.length && out.length < BLIND_ELEMENTS; i += 4) {
      const x = view.getUint32(i) & 0x7fffffff;
      if (x < FIELD_ORDER) out.push(x);
    }
  }
  return out;
}

/** `keccak256(memo)`: what the proof binds in its context. */
export function memoHash(memo: string | Uint8Array): string {
  return hex(keccak_256(typeof memo === "string" ? unhex(memo) : memo));
}

// ------------------------------------------------------------------------------ hints

export const HINT_FORMAT = 0x01;
const BODY_BYTES = 31;
const CHECK_BYTES = 3;
const DEPOSIT_TAG_BYTES = 15;
/** Frozen operation codes of this pool's actions (SPEC §4.13), and 0x0c for a consolidation. */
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
const NAMES = new Map<number, Op>(
  Object.entries(OPS).map(([k, v]) => [v, k as Op]),
);

function keystream(
  recoveryKey: Uint8Array,
  chainId: bigint,
  pool: string,
  nullifier: Uint8Array,
  outputs: Uint8Array[],
) {
  const digest = bytesToHex(keccak_256(concatBytes(...outputs)));
  const info = `seal.hint|action|${chainId}|${pool.toLowerCase()}|a:${bytesToHex(nullifier)}|${digest}`;
  return hkdf(
    sha256,
    recoveryKey,
    utf8ToBytes("seal.hint"),
    utf8ToBytes(info),
    BODY_BYTES,
  );
}

function valueBytes(v: bigint): Uint8Array {
  if (v < 0n) throw new RangeError("negative");
  if (v === 0n) return new Uint8Array(0);
  const h = v.toString(16);
  return Uint8Array.from((h.length % 2 ? `0${h}` : h).match(/../g)!, (x) =>
    parseInt(x, 16),
  );
}

/**
 * An action's hint: `0x01 ‖ (op ‖ len(a) << 4 | len(b) ‖ a ‖ b ‖ zeros) XOR HKDF(R, "seal.hint",
 * "seal.hint|action|<chain>|<pool>|a:<first nullifier>|<keccak256(cmOut words)>", 31)`. The prover
 * derives it itself from the words; this is the reader's side and the vectors' check.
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
  if (op === "direct" && va.length + vb.length > BODY_BYTES - 2 - CHECK_BYTES)
    vb = new Uint8Array(0);
  if (
    va.length > 15 ||
    vb.length > 15 ||
    va.length + vb.length > BODY_BYTES - 2 - CHECK_BYTES
  )
    throw new RangeError("values too large for one hint");
  const plain = new Uint8Array(BODY_BYTES);
  plain[0] = OPS[op];
  plain[1] = (va.length << 4) | vb.length;
  plain.set(va, 2);
  plain.set(vb, 2 + va.length);
  const s = keystream(recoveryKey, chainId, pool, nullifier, outputs);
  return concatBytes(
    Uint8Array.of(HINT_FORMAT),
    plain.map((x, i) => x ^ s[i]),
  );
}

/** Opens a hint with the action's first nullifier and its outputs; undefined if the check fails. */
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
  for (let i = 2 + la + lb; i < BODY_BYTES; i++)
    if (plain[i] !== 0) return undefined;
  if ((la && plain[2] === 0) || (lb && plain[2 + la] === 0)) return undefined;
  const read = (at: number, n: number) =>
    n ? BigInt(`0x${bytesToHex(plain.subarray(at, at + n))}`) : 0n;
  return { op, a: read(2, la), b: read(2 + la, lb) };
}

/**
 * A deposit's hint: `0x01 ‖ n ‖ HKDF(R, "seal.hint", "seal.hint|deposit|<chain>|<pool>|d:<hex n>",
 * 15)` for the 16-byte deposit nonce `n` (SPEC §4.13). The prover's `depositNote` returns it for a
 * random nonce; a deposit address derives its nonce and needs it here.
 */
export function depositHint(
  recoveryKey: Uint8Array,
  chainId: bigint,
  pool: string,
  nonce: Uint8Array,
): string {
  if (nonce.length !== DEPOSIT_NONCE_BYTES)
    throw new Error("deposit nonce size");
  const tag = hkdf(
    sha256,
    recoveryKey,
    utf8ToBytes("seal.hint"),
    utf8ToBytes(
      `seal.hint|deposit|${chainId}|${pool.toLowerCase()}|d:${bytesToHex(nonce)}`,
    ),
    DEPOSIT_TAG_BYTES,
  );
  return hex(concatBytes(Uint8Array.of(HINT_FORMAT), nonce, tag));
}

/** The nonce of a deposit hint, when its tag is this account's. */
export function openDepositHint(
  recoveryKey: Uint8Array,
  chainId: bigint,
  pool: string,
  hint: string,
): Uint8Array | undefined {
  const bytes = unhex(hint);
  if (bytes.length !== HINT_BYTES || bytes[0] !== HINT_FORMAT) return undefined;
  const nonce = bytes.slice(1, 1 + DEPOSIT_NONCE_BYTES);
  return depositHint(recoveryKey, chainId, pool, nonce) === hex(bytes)
    ? nonce
    : undefined;
}

/** The off-chain envelope, its bound hash, and the action hint for the pool. */
export function memoOf(envelope: Uint8Array, hint: Uint8Array) {
  if (envelope.length !== ENVELOPE_BYTES || hint.length !== HINT_BYTES)
    throw new Error("memo parts");
  const memo = Uint8Array.from(envelope);
  return { memo, memoHash: keccak_256(memo), hint: Uint8Array.from(hint) };
}
