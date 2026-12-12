/**
 * The SEAL address's text form (docs/hash-based/SPEC.md §4.13, "SEAL addresses"). It has no
 * dependency, so the landing page checks a pasted address with the app's own code.
 *
 * `SEAL_`, then the 1,226 address bytes in base 52 (`A`–`Z`, `a`–`z`): 175 blocks of 7 bytes as
 * 10 letters and a last block of 1 byte as 2 letters, each block a big-endian number with its
 * most significant letter first. Last comes one Luhn mod 52 check letter over the 1,752 letters
 * before it. 1,758 characters, letters only after the prefix: one word that never wraps, selects
 * whole and needs no escaping in a URL.
 *
 * The bytes (`stark/address.ts`) carry their own 4-byte keccak256 checksum.
 */
export const XWING_PUBLIC_KEY_BYTES = 1216;
export const SEAL_ADDRESS_PREFIX = "SEAL_";
export const SEAL_ADDRESS_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
/** Suite ‖ pk ‖ packed viewing key ‖ checksum. */
export const SEAL_ADDRESS_BYTES = 1226;
export const PACKED_VIEWING_KEY_BYTES = 1189;
const RADIX = 52;
const BYTE_BLOCK = 7;
const TEXT_BLOCK = 10;
const LAST_BYTES = SEAL_ADDRESS_BYTES % BYTE_BLOCK; // 1
/** The fewest letters that hold a 1-byte block: 52^2 ≥ 256. */
const LAST_TEXT = 2;
const FULL_BLOCKS = (SEAL_ADDRESS_BYTES - LAST_BYTES) / BYTE_BLOCK; // 175
const DATA_LETTERS = FULL_BLOCKS * TEXT_BLOCK + LAST_TEXT; // 1,752
export const SEAL_ADDRESS_LENGTH =
  SEAL_ADDRESS_PREFIX.length + DATA_LETTERS + 1; // 1,758
/** The longest text an address field needs to take. */
export const MAX_PAYMENT_ADDRESS_TEXT_LENGTH = SEAL_ADDRESS_LENGTH;

/**
 * Why an address was refused, in the order they are checked: the text (`prefix`, `length`,
 * `alphabet`, `check` for the Luhn letter, `block` for a block above its byte range), then the
 * bytes (`suite`, `checksum`, `field` for the key, `key` for the viewing key).
 */
export type SealAddressProblem =
  | "prefix"
  | "length"
  | "alphabet"
  | "check"
  | "block"
  | "suite"
  | "checksum"
  | "field"
  | "key";

const MESSAGES: Record<SealAddressProblem, string> = {
  prefix: "A SEAL address starts with SEAL_.",
  length:
    "This SEAL address is incomplete. Copy or scan the complete address again.",
  alphabet:
    "A SEAL address has only letters after SEAL_. Copy or scan the complete address again.",
  check:
    "This SEAL address has a typo: its check letter does not match. Copy or scan the complete address again.",
  block:
    "This SEAL address is damaged. Copy or scan the complete address again.",
  suite: "This SEAL address is from a version this app does not support.",
  checksum:
    "This SEAL address is damaged: its checksum does not match. Copy or scan the complete address again.",
  field:
    "This SEAL address holds an invalid key. Copy or scan the complete address again.",
  key: "This SEAL address holds an invalid viewing key. Copy or scan the complete address again.",
};

export class SealAddressError extends Error {
  readonly problem: SealAddressProblem;
  constructor(problem: SealAddressProblem) {
    super(MESSAGES[problem]);
    this.name = "SealAddressError";
    this.problem = problem;
  }
}

const DIGIT = new Map(
  [...SEAL_ADDRESS_ALPHABET].map((letter, value) => [letter, value]),
);

/**
 * Luhn mod 52 over `letters`, rightmost first: every second letter from the right, starting with
 * the rightmost when `check` is false, is doubled and its two base-52 digits summed. With the
 * check letter appended the sum is 0 mod 52. It detects every single-letter substitution and
 * every swap of two adjacent letters except `A`↔`z` (Luhn's 0↔N−1 case, like 09↔90 in base 10),
 * which the byte checksum catches.
 */
function luhnSum(letters: string, doubleFirst: boolean) {
  let sum = 0;
  let double = doubleFirst;
  for (let i = letters.length - 1; i >= 0; i--) {
    let addend = DIGIT.get(letters[i])!;
    if (double) {
      addend *= 2;
      addend = Math.floor(addend / RADIX) + (addend % RADIX);
    }
    sum += addend;
    double = !double;
  }
  return sum % RADIX;
}

/** The Luhn mod 52 check letter of `letters`. */
export function sealCheckLetter(letters: string): string {
  return SEAL_ADDRESS_ALPHABET[(RADIX - luhnSum(letters, true)) % RADIX];
}

/** The text's first problem, or undefined: no keccak256, no key check. */
function textProblem(value: string): SealAddressProblem | undefined {
  if (!value.startsWith(SEAL_ADDRESS_PREFIX)) return "prefix";
  if (value.length !== SEAL_ADDRESS_LENGTH) return "length";
  const letters = value.slice(SEAL_ADDRESS_PREFIX.length);
  for (const letter of letters) if (!DIGIT.has(letter)) return "alphabet";
  if (luhnSum(letters, false) !== 0) return "check";
  return undefined;
}

/**
 * Whether `value` has a SEAL address's shape and a valid check letter. The bytes are checked only
 * by `decodeSealAddress` (`stark/address.ts`).
 */
export function isSealAddressText(value: string): boolean {
  return textProblem(value) === undefined;
}

function readBlock(bytes: Uint8Array): bigint {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  return value;
}

/** The text of 1,226 address bytes: prefix, base-52 blocks and the check letter. */
export function encodeAddressBytes(bytes: Uint8Array): string {
  if (bytes.length !== SEAL_ADDRESS_BYTES)
    throw new Error("A SEAL address is 1,226 bytes");
  let letters = "";
  for (let start = 0; start < bytes.length; start += BYTE_BLOCK) {
    const block = bytes.subarray(start, start + BYTE_BLOCK);
    let value = readBlock(block);
    const digits = Array<string>(
      block.length === BYTE_BLOCK ? TEXT_BLOCK : LAST_TEXT,
    );
    for (let i = digits.length - 1; i >= 0; i--) {
      digits[i] = SEAL_ADDRESS_ALPHABET[Number(value % 52n)];
      value /= 52n;
    }
    letters += digits.join("");
  }
  return SEAL_ADDRESS_PREFIX + letters + sealCheckLetter(letters);
}

/** The 1,226 bytes of an address's text, after its text checks; `SealAddressError` otherwise. */
export function decodeAddressBytes(text: string): Uint8Array {
  const problem = textProblem(text);
  if (problem) throw new SealAddressError(problem);
  const bytes = new Uint8Array(SEAL_ADDRESS_BYTES);
  let at = SEAL_ADDRESS_PREFIX.length;
  for (let offset = 0; offset < bytes.length; offset += BYTE_BLOCK) {
    const block = bytes.subarray(offset, offset + BYTE_BLOCK);
    const count = block.length === BYTE_BLOCK ? TEXT_BLOCK : LAST_TEXT;
    let value = 0n;
    for (const letter of text.slice(at, at + count))
      value = value * 52n + BigInt(DIGIT.get(letter)!);
    at += count;
    for (let i = block.length - 1; i >= 0; i--) {
      block[i] = Number(value & 255n);
      value >>= 8n;
    }
    // Each block has one spelling: a value at or above 256^bytes is refused.
    if (value !== 0n) throw new SealAddressError("block");
  }
  return bytes;
}

const POLY_BYTES = 384;
const PACKED_POLY_BYTES = 375;
const POLYNOMIALS = 3;
const Q = 3329n;

function writeInteger(value: bigint, target: Uint8Array) {
  for (let i = target.length - 1; i >= 0; i--) {
    target[i] = Number(value & 255n);
    value >>= 8n;
  }
  if (value !== 0n) throw new Error("A packed polynomial is out of range");
}

/**
 * The viewing key in 1,189 bytes: each ML-KEM-768 polynomial's 256 coefficients (12-bit,
 * little-endian, two per three bytes) ranked in radix q = 3329, first coefficient most
 * significant, as 375 big-endian bytes; then the ML-KEM seed ρ and the X25519 key verbatim.
 */
export function packAddressViewingKey(key: Uint8Array): Uint8Array {
  if (key.length !== XWING_PUBLIC_KEY_BYTES)
    throw new Error("Invalid X-Wing viewing key length");
  const packed = new Uint8Array(PACKED_VIEWING_KEY_BYTES);
  for (let poly = 0; poly < POLYNOMIALS; poly++) {
    const start = poly * POLY_BYTES;
    let value = 0n;
    for (let i = start; i < start + POLY_BYTES; i += 3) {
      const a = BigInt(key[i] | ((key[i + 1] & 15) << 8));
      const b = BigInt((key[i + 1] >> 4) | (key[i + 2] << 4));
      if (a >= Q || b >= Q) throw new Error("Invalid ML-KEM coefficient");
      value = (value * Q + a) * Q + b;
    }
    writeInteger(
      value,
      packed.subarray(poly * PACKED_POLY_BYTES, (poly + 1) * PACKED_POLY_BYTES),
    );
  }
  packed.set(
    key.subarray(POLYNOMIALS * POLY_BYTES),
    POLYNOMIALS * PACKED_POLY_BYTES,
  );
  return packed;
}

/** The 1,216-byte viewing key of its packed form; `SealAddressError("key")` when out of range. */
export function unpackAddressViewingKey(packed: Uint8Array): Uint8Array {
  if (packed.length !== PACKED_VIEWING_KEY_BYTES)
    throw new Error("Invalid packed viewing key length");
  const key = new Uint8Array(XWING_PUBLIC_KEY_BYTES);
  for (let poly = 0; poly < POLYNOMIALS; poly++) {
    let value = readBlock(
      packed.subarray(poly * PACKED_POLY_BYTES, (poly + 1) * PACKED_POLY_BYTES),
    );
    const start = poly * POLY_BYTES;
    for (let i = start + POLY_BYTES - 3; i >= start; i -= 3) {
      const b = Number(value % Q);
      value /= Q;
      const a = Number(value % Q);
      value /= Q;
      key[i] = a & 255;
      key[i + 1] = (a >> 8) | ((b & 15) << 4);
      key[i + 2] = b >> 4;
    }
    if (value !== 0n) throw new SealAddressError("key");
  }
  key.set(
    packed.subarray(POLYNOMIALS * PACKED_POLY_BYTES),
    POLYNOMIALS * POLY_BYTES,
  );
  return key;
}
