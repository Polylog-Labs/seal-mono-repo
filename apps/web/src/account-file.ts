/**
 * The SEAL account file of the hash-based pool (docs/protocol/ACCOUNT_STATE.md): the one portable
 * form of an account, shared with seal-cli (`seal account export` / `import`). Only the 24 words
 * open it, on any device and origin, with no SEAL service involved:
 *
 *   { "format": "seal-account", "stack": "hash-based",
 *     "nonce": <base64, 12 bytes>, "ciphertext": <base64> }
 *
 *   key       = K("seal.root|vault") = HKDF-SHA256(BIP39 seed, "seal.root", "seal.root|vault", 32)
 *   payload   = AES-256-GCM decrypt of nonce/ciphertext under key, additional data UTF-8
 *               "seal-account|hash-based"
 *
 * The payload is UTF-8 JSON of the account document (account-document.ts). Base64 is RFC 4648
 * standard alphabet with padding. A file with an unsupported format (`seal-account` with a `version`), its
 * vaults, revisions and multichain bundles are refused, never migrated (`UnsupportedAccountFormatError`).
 *
 * This module also wraps a device's vault key under its device password (Argon2id, then
 * AES-256-GCM): the access record keeps that header (private-account.ts). The password never
 * protects a file.
 */
import { en } from "../../shared/i18n/core";
import { MAX_ACCOUNT_BYTES } from "./account-codec";

export const ACCOUNT_FILE_FORMAT = "seal-account";
/** The version of the device-password key wrap (`AccountFileHeader`), kept in access records. */
export const ACCOUNT_FILE_VERSION = 2;
export const STACK = "hash-based";

export interface AccountKdf {
  name: "argon2id";
  memoryKiB: number;
  passes: number;
  parallelism: 1;
  salt: string;
}
export interface SealedBytes {
  iv: string;
  ciphertext: string;
}
export interface AccountFileHeader {
  format: typeof ACCOUNT_FILE_FORMAT;
  version: typeof ACCOUNT_FILE_VERSION;
  kdf: AccountKdf;
  wrappedKey: SealedBytes;
}

/** About 0.6 s on a 4× throttled laptop core, under 1 s at 6× (see report). */
export const DEFAULT_KDF_COST = { memoryKiB: 65_536, passes: 3 } as const;

/**
 * Parameters are read from files we did not write. A hostile file must not
 * make this device allocate gigabytes or grind for minutes, and a file below
 * the floor would protect its contents too weakly to accept.
 */
export const KDF_LIMITS = {
  minMemoryKiB: 19_456,
  maxMemoryKiB: 262_144,
  minPasses: 1,
  maxPasses: 8,
  /** memoryKiB × passes: 256 MiB × 4 or 64 MiB × 16 is the most work allowed. */
  maxWork: 1_048_576,
  minSaltBytes: 16,
  maxSaltBytes: 64,
} as const;

const SALT_BYTES = 16;
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export class AccountFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AccountFileError";
  }
}
/** A file that would be longer than MAX_ACCOUNT_BYTES: nothing was written. */
export class AccountFileSizeError extends Error {
  constructor() {
    super(
      "This account is larger than an account file can hold. Nothing was removed.",
    );
    this.name = "AccountFileSizeError";
  }
}
export class WrongPasswordError extends Error {
  constructor() {
    super(
      en("That password doesn’t open this account. Check it and try again."),
    );
    this.name = "WrongPasswordError";
  }
}
/**
 * The browser failed while checking a password, for a reason that says nothing about the
 * password (an unusable key, an engine error). Never shown as a wrong password: a person told
 * their correct password is wrong stops trusting it, and may lock themselves out for good.
 */
export class PasswordCheckError extends Error {
  constructor(cause: unknown) {
    const detail =
      cause instanceof Error
        ? `${cause.name}: ${cause.message}`
        : String(cause);
    super(
      en`This browser couldn’t check the password (${detail}). Nothing was changed. Reload SEAL and try again. If this continues, restore with your 24 words or recovery PDF.`,
      { cause },
    );
    this.name = "PasswordCheckError";
  }
}

/** Standard base64 with padding; rejects any non-canonical spelling. */
export function encodeBase64(bytes: Uint8Array) {
  let text = "";
  for (let offset = 0; offset < bytes.length; offset += 32_768)
    text += String.fromCharCode(...bytes.subarray(offset, offset + 32_768));
  return btoa(text);
}
export function decodeBase64(
  value: unknown,
  min: number,
  max = min,
): Uint8Array<ArrayBuffer> {
  if (
    typeof value !== "string" ||
    value.length % 4 !== 0 ||
    value.length > Math.ceil(max / 3) * 4 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(value)
  )
    throw new AccountFileError("This account file is damaged.");
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
  } catch {
    throw new AccountFileError("This account file is damaged.");
  }
  if (bytes.length < min || bytes.length > max || encodeBase64(bytes) !== value)
    throw new AccountFileError("This account file is damaged.");
  return bytes;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const exactKeys = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));

export function validateKdf(value: unknown): AccountKdf {
  if (
    !isRecord(value) ||
    !exactKeys(value, ["name", "memoryKiB", "passes", "parallelism", "salt"]) ||
    value.name !== "argon2id" ||
    value.parallelism !== 1
  )
    throw new AccountFileError(
      "This account file uses settings this app doesn’t support.",
    );
  const { memoryKiB, passes } = value;
  if (
    !Number.isSafeInteger(memoryKiB) ||
    !Number.isSafeInteger(passes) ||
    (memoryKiB as number) < KDF_LIMITS.minMemoryKiB ||
    (memoryKiB as number) > KDF_LIMITS.maxMemoryKiB ||
    (passes as number) < KDF_LIMITS.minPasses ||
    (passes as number) > KDF_LIMITS.maxPasses ||
    (memoryKiB as number) * (passes as number) > KDF_LIMITS.maxWork
  )
    throw new AccountFileError(
      "This account file asks for password settings outside the safe range.",
    );
  decodeBase64(value.salt, KDF_LIMITS.minSaltBytes, KDF_LIMITS.maxSaltBytes);
  return {
    name: "argon2id",
    memoryKiB: memoryKiB as number,
    passes: passes as number,
    parallelism: 1,
    salt: value.salt as string,
  };
}

function validateSealed(value: unknown, min: number, max: number) {
  if (!isRecord(value) || !exactKeys(value, ["iv", "ciphertext"]))
    throw new AccountFileError("This account file is damaged.");
  decodeBase64(value.iv, IV_BYTES);
  decodeBase64(value.ciphertext, min, max);
  return { iv: value.iv as string, ciphertext: value.ciphertext as string };
}

export function validateHeader(value: unknown): AccountFileHeader {
  if (
    !isRecord(value) ||
    value.format !== ACCOUNT_FILE_FORMAT ||
    value.version !== ACCOUNT_FILE_VERSION
  )
    throw new AccountFileError(
      isRecord(value) && value.format === ACCOUNT_FILE_FORMAT
        ? en(
            "This account file comes from an older version of SEAL and can’t be opened. Create a new account.",
          )
        : en(
            "Choose a SEAL account file (.json). Payment files belong in Receive.",
          ),
    );
  return {
    format: ACCOUNT_FILE_FORMAT,
    version: ACCOUNT_FILE_VERSION,
    kdf: validateKdf(value.kdf),
    wrappedKey: validateSealed(
      value.wrappedKey,
      KEY_BYTES + TAG_BYTES,
      KEY_BYTES + TAG_BYTES,
    ),
  };
}

const utf8 = (text: string) => new TextEncoder().encode(text);
const kdfJson = (kdf: AccountKdf) => ({
  name: kdf.name,
  memoryKiB: kdf.memoryKiB,
  passes: kdf.passes,
  parallelism: kdf.parallelism,
  salt: kdf.salt,
});
/** Additional data for the wrapped key: the wrapping parameters can't be swapped. */
export const wrappingAad = (kdf: AccountKdf) =>
  utf8(
    JSON.stringify({
      format: ACCOUNT_FILE_FORMAT,
      version: ACCOUNT_FILE_VERSION,
      kdf: kdfJson(kdf),
    }),
  );
export function newKdf(
  cost: { memoryKiB: number; passes: number } = DEFAULT_KDF_COST,
): AccountKdf {
  return validateKdf({
    name: "argon2id",
    memoryKiB: cost.memoryKiB,
    passes: cost.passes,
    parallelism: 1,
    salt: encodeBase64(crypto.getRandomValues(new Uint8Array(SALT_BYTES))),
  });
}

/** A fresh random vault key; the caller zeroes it once it is wrapped and imported. */
export const newVaultKeyBytes = () =>
  crypto.getRandomValues(new Uint8Array(KEY_BYTES));

export function importVaultKey(raw: Uint8Array) {
  if (raw.length !== KEY_BYTES) throw new Error("Invalid vault key.");
  return crypto.subtle.importKey("raw", new Uint8Array(raw), "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

/** Wraps the vault key under a key derived from the password (see account-kdf). */
export async function wrapVaultKey(
  raw: Uint8Array,
  wrappingKey: CryptoKey,
  kdf: AccountKdf,
): Promise<AccountFileHeader> {
  if (raw.length !== KEY_BYTES) throw new Error("Invalid vault key.");
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: wrappingAad(kdf) },
    wrappingKey,
    new Uint8Array(raw),
  );
  return {
    format: ACCOUNT_FILE_FORMAT,
    version: ACCOUNT_FILE_VERSION,
    kdf: validateKdf(kdf),
    wrappedKey: {
      iv: encodeBase64(iv),
      ciphertext: encodeBase64(new Uint8Array(ciphertext)),
    },
  };
}

/**
 * The raw vault key, for re-wrapping it under a new password.
 * The caller zeroes it. A wrong password fails AES-GCM authentication.
 */
export async function unwrapVaultKeyBytes(
  header: AccountFileHeader,
  wrappingKey: CryptoKey,
) {
  try {
    return new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: decodeBase64(header.wrappedKey.iv, IV_BYTES),
          additionalData: wrappingAad(header.kdf),
        },
        wrappingKey,
        decodeBase64(header.wrappedKey.ciphertext, KEY_BYTES + TAG_BYTES),
      ),
    );
  } catch (error) {
    if (error instanceof AccountFileError) throw error;
    // AES-GCM reports a failed authentication, and only that, as OperationError: the wrapping
    // key is wrong, so the password is. Anything else is the browser's failure, not the person's.
    if (error instanceof Error && error.name === "OperationError")
      throw new WrongPasswordError();
    throw new PasswordCheckError(error);
  }
}

// ---------------------------------------------------------------------------------------------
// The account file.

const FILE_AAD = utf8(`${ACCOUNT_FILE_FORMAT}|${STACK}`);
export interface SealedAccountFile {
  format: typeof ACCOUNT_FILE_FORMAT;
  stack: typeof STACK;
  nonce: string;
  ciphertext: string;
}

/** The selected account envelope belongs to an unsupported proof stack. */
export class UnsupportedAccountFormatError extends AccountFileError {
  constructor() {
    super(
      en(
        "This account file uses an unsupported format. Choose a SealPool recovery file.",
      ),
    );
    this.name = "UnsupportedAccountFormatError";
  }
}
/** Whether an account envelope identifies an unsupported proof stack. */
export function isUnsupportedAccountFormat(value: unknown) {
  return (
    isRecord(value) &&
    typeof value.format === "string" &&
    value.format.startsWith("seal-") &&
    value.format.split("-").includes("account") &&
    value.stack !== STACK
  );
}

/** Parses and checks a file's shape before anything is decrypted. */
export function parseSealedAccountFile(text: string): SealedAccountFile {
  if (typeof text !== "string" || text.length > MAX_ACCOUNT_BYTES)
    throw new AccountFileError("This account file is too large.");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new AccountFileError(
      "Choose a SEAL account file (.json). This file isn’t readable.",
    );
  }
  if (isUnsupportedAccountFormat(value))
    throw new UnsupportedAccountFormatError();
  if (
    !isRecord(value) ||
    value.format !== ACCOUNT_FILE_FORMAT ||
    value.stack !== STACK
  )
    throw new AccountFileError(
      en(
        "Choose a SEAL account file (.json). Payment files belong in Receive.",
      ),
    );
  if (!exactKeys(value, ["format", "stack", "nonce", "ciphertext"]))
    throw new AccountFileError("This account file is damaged.");
  decodeBase64(value.nonce, IV_BYTES);
  decodeBase64(value.ciphertext, TAG_BYTES, MAX_ACCOUNT_BYTES);
  return {
    format: ACCOUNT_FILE_FORMAT,
    stack: STACK,
    nonce: value.nonce as string,
    ciphertext: value.ciphertext as string,
  };
}

/** Seals `payload` (the account document) under the vault key. */
export async function sealAccountFile(
  vaultKey: CryptoKey,
  payload: unknown,
): Promise<string> {
  const nonce = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const plaintext = utf8(JSON.stringify(payload));
  try {
    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce, additionalData: FILE_AAD },
      vaultKey,
      plaintext,
    );
    const text = JSON.stringify({
      format: ACCOUNT_FILE_FORMAT,
      stack: STACK,
      nonce: encodeBase64(nonce),
      ciphertext: encodeBase64(new Uint8Array(ciphertext)),
    } satisfies SealedAccountFile);
    if (text.length > MAX_ACCOUNT_BYTES) throw new AccountFileSizeError();
    return text;
  } finally {
    plaintext.fill(0);
  }
}

/** The payload of a file: any change to it, or other words, fails here. */
export async function openAccountFile<T = unknown>(
  file: SealedAccountFile,
  vaultKey: CryptoKey,
): Promise<T> {
  let plaintext: Uint8Array;
  try {
    plaintext = new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: decodeBase64(file.nonce, IV_BYTES),
          additionalData: FILE_AAD,
        },
        vaultKey,
        decodeBase64(file.ciphertext, TAG_BYTES, MAX_ACCOUNT_BYTES),
      ),
    );
  } catch (error) {
    if (error instanceof AccountFileError) throw error;
    throw new AccountFileError(
      "This account file belongs to other recovery words, or it was changed.",
    );
  }
  try {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(plaintext),
    );
  } catch {
    throw new AccountFileError("This account file is damaged.");
  } finally {
    plaintext.fill(0);
  }
}
