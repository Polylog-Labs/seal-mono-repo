/**
 * Automatic account backup, format 2. Every copy goes to a fresh slot that only the recovery words
 * can name, and every write is signed by that slot's own one-time key (docs/guides/BACKUP.md,
 * docs/protocol/KEYS.md "Relayer backups"). A relayer sees unrelated-looking slots of one fixed
 * size; it can't tell two copies of one account apart, write into a slot first, or alter a copy.
 *
 *   prf      = HKDF(BIP39 seed, "seal.root", "seal.root|backup")              (32 bytes)
 *   B(label) = HKDF-SHA-256(ikm = prf, salt = UTF-8 "seal.backup.v2", info = UTF-8 label, 32)
 *   enc      = B("seal.backup.v2|encrypt")    AES-256-GCM key of every copy
 *   sign     = B("seal.backup.v2|sign")       root of the slots' one-time write keys
 *   erase    = B("seal.backup.v2|erase")      root of the slots' erase tokens
 *
 * Slot i = 0, 1, 2, … (one per copy, never reused):
 *
 *   w_i      = HKDF(ikm = sign, salt = empty, info = "seal.backup.v2|slot|<i>", 32)
 *   s_i[j,b] = HMAC-SHA-256(w_i, uint16be(2j + b))      j = 0…255, b = 0, 1 (Lamport secrets)
 *   p_i[j,b] = SHA-256(s_i[j,b])
 *   id_i     = SHA-256(p_i[0,0] ‖ p_i[0,1] ‖ … ‖ p_i[255,1])     the slot ID: its write key
 *   d_i      = HKDF(ikm = erase, salt = empty, info = "seal.backup.v2|erase|<i>", 32)
 *   e_i      = SHA-256(d_i)                                       stored with the copy
 *
 * A write is {data, signature, erase = e_i}. Its message is
 * m = SHA-256("seal.backup.v2|write" ‖ id_i ‖ e_i ‖ SHA-256(data)), and its signature reveals, for
 * each bit m_j (most significant first), s_i[j, m_j] and p_i[j, 1 − m_j]: 16 KiB. A relayer
 * recomputes id_i from it, so only the words can fill a slot, and it is hash-based throughout.
 * Each slot's key signs one write: the app keeps a signed write until a relayer stores it and
 * sends the same bytes again (a lost one is re-signed at most once more).
 *
 * The data is exactly BACKUP_BUCKET bytes, whatever the account's size:
 *
 *   0x02 ‖ iv (12) ‖ AES-256-GCM(enc, iv, aad, plaintext) (ciphertext ‖ 16-byte tag)
 *   aad       = UTF-8 "seal-backup:2:<id_i>"
 *   plaintext = uint64be(i) ‖ uint64be(saved at, ms) ‖ SHA-256(file) ‖ uint32be(len(file)) ‖ file ‖ zeros
 *
 * `file` is the account file (account-file.ts), itself encrypted under the vault key the same
 * words derive. It must fit whole (`BackupTooLargeError`): nothing is cut to make it fit. Erasing
 * slot i reveals
 * d_i; the relayer keeps only the ID and d_i, which proves to the words' owner, and only to them,
 * that the copy was erased rather than lost.
 */
// Not declared dependencies of this workspace: @noble/hashes is installed at the repository root
// (see account-argon2.ts), and its synchronous SHA-256 keeps a slot's 1,024 hashes fast.
import { en } from "../../shared/i18n/core";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";

export const BACKUP_FORMAT = "seal-backup-v2";
/** The one size of every stored copy. */
export const BACKUP_BUCKET = 1_048_576;
export const SIGNATURE_BYTES = 256 * 64;
const SALT = "seal.backup.v2";
const ENVELOPE_VERSION = 2;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const OVERHEAD = 1 + IV_BYTES + TAG_BYTES;
const HEADER = 8 + 8 + 32 + 4;
export const MAX_BACKUP_FILE = BACKUP_BUCKET - OVERHEAD - HEADER;

const utf8 = (text: string) => new TextEncoder().encode(text);

export class BackupTooLargeError extends Error {
  constructor() {
    super(
      en(
        "This account is too large for automatic backup. Save it to a folder or as a file instead.",
      ),
    );
    this.name = "BackupTooLargeError";
  }
}
export class BackupDamagedError extends Error {
  constructor() {
    super(en("This backup copy didn’t open with your recovery words."));
    this.name = "BackupDamagedError";
  }
}

export const toHex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
export function fromHex(value: string, length: number) {
  if (
    typeof value !== "string" ||
    !new RegExp(`^[0-9a-f]{${length * 2}}$`).test(value)
  )
    throw new Error("Invalid hex value.");
  return Uint8Array.from(value.match(/../g)!, (pair) => parseInt(pair, 16));
}
const digest = async (bytes: Uint8Array) =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};
const equal = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

/** One slot's write key, erase token and ID. Secret: zero it with `wipe` when done. */
export interface SlotKey {
  index: number;
  id: string;
  /** e_i, as hex. */
  erase: string;
  /** d_i, as hex: revealed only to erase the copy. */
  eraseToken: string;
  /** The Lamport signature of one message. */
  sign(message: Uint8Array): Uint8Array;
  wipe(): void;
}

export interface BackupKeys {
  /** Non-extractable AES-256-GCM key of every copy. */
  key: CryptoKey;
  /** The ID of slot `index`. */
  slot(index: number): Promise<string>;
  /** Slot `index`'s write key. */
  slotKey(index: number): Promise<SlotKey>;
  /** The erase token d_i of slot `index`, as hex. */
  eraseToken(index: number): Promise<string>;
}

async function hkdfBits(ikm: CryptoKey, salt: Uint8Array, info: Uint8Array) {
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: new Uint8Array(salt),
        info: new Uint8Array(info),
      },
      ikm,
      256,
    ),
  );
}
const hkdfKey = (bytes: Uint8Array) =>
  crypto.subtle.importKey("raw", new Uint8Array(bytes), "HKDF", false, [
    "deriveBits",
  ]);
const EMPTY = new Uint8Array(0);

function index(value: number) {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new Error("Invalid backup slot.");
  return value;
}
function uint64(value: number) {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, BigInt(index(value)));
  return bytes;
}

/** Lamport keys from w_i: the 512 secrets and their hashes, in (j, b) order. */
function lamport(w: Uint8Array) {
  const secrets: Uint8Array[] = [];
  const publics: Uint8Array[] = [];
  const position = new Uint8Array(2);
  for (let k = 0; k < 512; k++) {
    position[0] = k >> 8;
    position[1] = k & 0xff;
    const secret = hmac(sha256, w, position);
    secrets.push(secret);
    publics.push(sha256(secret));
  }
  return { secrets, publics, id: sha256(concat(...publics)) };
}
const bit = (message: Uint8Array, j: number) =>
  (message[j >> 3] >> (7 - (j & 7))) & 1;

/** The ID a signature commits to: what a relayer checks against the slot it writes. */
export function signatureId(message: Uint8Array, signature: Uint8Array) {
  if (message.length !== 32 || signature.length !== SIGNATURE_BYTES)
    throw new Error("Invalid backup signature.");
  const publics = new Uint8Array(512 * 32);
  for (let j = 0; j < 256; j++) {
    const b = bit(message, j);
    const revealed = signature.subarray(j * 64, j * 64 + 32);
    const other = signature.subarray(j * 64 + 32, j * 64 + 64);
    publics.set(sha256(revealed), (2 * j + b) * 32);
    publics.set(other, (2 * j + 1 - b) * 32);
  }
  return toHex(sha256(publics));
}

/** The message a write signs: its slot, its erase commitment and its data. */
export function writeMessage(id: string, erase: string, data: Uint8Array) {
  return sha256(
    concat(
      utf8("seal.backup.v2|write"),
      fromHex(id, 32),
      fromHex(erase, 32),
      sha256(data),
    ),
  );
}

/** Derives every backup key from the words' backup secret; the caller zeroes it. */
export async function deriveBackupKeys(prf: Uint8Array): Promise<BackupKeys> {
  if (!(prf instanceof Uint8Array) || prf.length !== 32)
    throw new Error("These recovery words didn’t provide a backup key.");
  const root = await hkdfKey(prf);
  const salt = utf8(SALT);
  const encBytes = await hkdfBits(root, salt, utf8("seal.backup.v2|encrypt"));
  const signBytes = await hkdfBits(root, salt, utf8("seal.backup.v2|sign"));
  const eraseBytes = await hkdfBits(root, salt, utf8("seal.backup.v2|erase"));
  let key: CryptoKey, sign: CryptoKey, erase: CryptoKey;
  try {
    key = await crypto.subtle.importKey("raw", encBytes, "AES-GCM", false, [
      "encrypt",
      "decrypt",
    ]);
    sign = await hkdfKey(signBytes);
    erase = await hkdfKey(eraseBytes);
  } finally {
    encBytes.fill(0);
    signBytes.fill(0);
    eraseBytes.fill(0);
  }
  const ids = new Map<number, string>();
  const eraseToken = async (i: number) => {
    const token = await hkdfBits(
      erase,
      EMPTY,
      utf8(`seal.backup.v2|erase|${index(i)}`),
    );
    try {
      return toHex(token);
    } finally {
      token.fill(0);
    }
  };
  const slotKey = async (i: number): Promise<SlotKey> => {
    const w = await hkdfBits(
      sign,
      EMPTY,
      utf8(`seal.backup.v2|slot|${index(i)}`),
    );
    const keys = lamport(w);
    w.fill(0);
    const id = toHex(keys.id);
    ids.set(i, id);
    const token = await eraseToken(i);
    let used = false;
    return {
      index: i,
      id,
      eraseToken: token,
      erase: toHex(sha256(fromHex(token, 32))),
      sign(message) {
        if (used) throw new Error("A slot's write key signs once.");
        if (message.length !== 32) throw new Error("Invalid backup message.");
        used = true;
        const signature = new Uint8Array(SIGNATURE_BYTES);
        for (let j = 0; j < 256; j++) {
          const b = bit(message, j);
          signature.set(keys.secrets[2 * j + b], j * 64);
          signature.set(keys.publics[2 * j + 1 - b], j * 64 + 32);
        }
        return signature;
      },
      wipe() {
        for (const secret of keys.secrets) secret.fill(0);
      },
    };
  };
  return {
    key,
    eraseToken,
    slotKey,
    async slot(i) {
      const known = ids.get(index(i));
      if (known) return known;
      const slot = await slotKey(i);
      slot.wipe();
      return slot.id;
    },
  };
}

const aad = (id: string) => utf8(`seal-backup:2:${id}`);

/** The account file must fit the one bucket with its header. */
export function assertBackupFits(fileBytes: number) {
  if (fileBytes > MAX_BACKUP_FILE) throw new BackupTooLargeError();
}

/** Encrypts and pads one copy of the account file for slot `slot.index`. */
export async function sealBackup(
  keys: BackupKeys,
  slot: { index: number; id: string },
  fileText: string,
  savedAt = Date.now(),
): Promise<Uint8Array> {
  const file = utf8(fileText);
  assertBackupFits(file.length);
  const plaintext = new Uint8Array(BACKUP_BUCKET - OVERHEAD);
  try {
    plaintext.set(uint64(slot.index), 0);
    plaintext.set(uint64(Math.max(0, Math.floor(savedAt))), 8);
    plaintext.set(await digest(file), 16);
    new DataView(plaintext.buffer).setUint32(48, file.length);
    plaintext.set(file, HEADER);
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const ciphertext = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: aad(slot.id) },
        keys.key,
        plaintext,
      ),
    );
    const blob = new Uint8Array(BACKUP_BUCKET);
    blob[0] = ENVELOPE_VERSION;
    blob.set(iv, 1);
    blob.set(ciphertext, 1 + IV_BYTES);
    return blob;
  } finally {
    plaintext.fill(0);
    file.fill(0);
  }
}

/**
 * Opens slot `slot.index`'s copy. Fails unless the blob is a whole bucket, was made with these
 * words for this slot, and its contents hash as recorded.
 */
export async function openBackup(
  keys: BackupKeys,
  slot: { index: number; id: string },
  blob: Uint8Array,
): Promise<{ text: string; savedAt: number }> {
  if (blob.length !== BACKUP_BUCKET || blob[0] !== ENVELOPE_VERSION)
    throw new BackupDamagedError();
  let plaintext: Uint8Array;
  try {
    plaintext = new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: blob.slice(1, 1 + IV_BYTES),
          additionalData: aad(slot.id),
        },
        keys.key,
        blob.slice(1 + IV_BYTES),
      ),
    );
  } catch {
    throw new BackupDamagedError();
  }
  try {
    const view = new DataView(plaintext.buffer);
    const length = view.getUint32(48);
    const savedAt = view.getBigUint64(8);
    if (
      view.getBigUint64(0) !== BigInt(slot.index) ||
      savedAt > BigInt(Number.MAX_SAFE_INTEGER) ||
      length > plaintext.length - HEADER ||
      plaintext.subarray(HEADER + length).some((byte) => byte !== 0)
    )
      throw new BackupDamagedError();
    const file = plaintext.slice(HEADER, HEADER + length);
    if (!equal(await digest(file), plaintext.subarray(16, 48)))
      throw new BackupDamagedError();
    return {
      text: new TextDecoder("utf-8", { fatal: true }).decode(file),
      savedAt: Number(savedAt),
    };
  } catch (error) {
    throw error instanceof BackupDamagedError
      ? error
      : new BackupDamagedError();
  } finally {
    plaintext.fill(0);
  }
}

/** A complete, signed write for one slot: what is posted, and resent unchanged until stored. */
export interface SignedWrite {
  index: number;
  id: string;
  body: string;
}
export async function signedWrite(
  keys: BackupKeys,
  index: number,
  fileText: string,
  savedAt = Date.now(),
): Promise<SignedWrite> {
  const slot = await keys.slotKey(index);
  try {
    const data = await sealBackup(keys, slot, fileText, savedAt);
    const signature = slot.sign(writeMessage(slot.id, slot.erase, data));
    return {
      index,
      id: slot.id,
      body: JSON.stringify({
        data: backupBase64(data),
        signature: backupBase64(signature),
        erase: slot.erase,
      }),
    };
  } finally {
    slot.wipe();
  }
}

/** Standard padded base64, as the relayer's API uses. */
export function backupBase64(bytes: Uint8Array) {
  let text = "";
  for (let offset = 0; offset < bytes.length; offset += 32_768)
    text += String.fromCharCode(...bytes.subarray(offset, offset + 32_768));
  return btoa(text);
}
export function backupFromBase64(text: string) {
  if (
    typeof text !== "string" ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(text) ||
    text.length % 4
  )
    throw new BackupDamagedError();
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
