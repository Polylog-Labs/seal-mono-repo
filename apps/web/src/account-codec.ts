/**
 * The account encoding of the web app's own records (contacts, activity and the other records a
 * device vault keeps beside the pool state): JSON with big integers as `{ "$bigint": "<decimal>" }`
 * and byte arrays as `{ "$bytes": "<base64>" }` (RFC 4648 standard alphabet, padded). Any other
 * spelling is refused.
 *
 * The pool state that seal-cli shares (account-document.ts) uses plain JSON instead: integers as
 * decimal strings, so another client needs no tags to read it.
 */
import * as utils from "ethers";

export type Json =
  | null
  | boolean
  | number
  | string
  | Json[]
  | { [key: string]: Json };

/** The most characters a device vault or an account file may hold. */
export const MAX_ACCOUNT_BYTES = 8_000_000;

export function stringify(value: unknown) {
  return JSON.stringify(value, (_key, item) =>
    typeof item === "bigint"
      ? { $bigint: item.toString() }
      : item instanceof Uint8Array
        ? { $bytes: bytesToBase64(item) }
        : item,
  );
}

export function parse<T>(value: string): T {
  return revive(JSON.parse(value), 0) as T;
}

/** Tagged JSON (`encode`d) back to values. */
export const decode = <T>(value: Json): T => revive(value, 0) as T;
/** Values to tagged JSON. */
export const encode = (value: unknown): Json => JSON.parse(stringify(value));

function revive(item: unknown, depth: number): unknown {
  if (depth > 200) throw new Error("Account data is nested too deeply");
  if (Array.isArray(item)) return item.map((entry) => revive(entry, depth + 1));
  if (!item || typeof item !== "object") return item;
  const record = item as Record<string, unknown>;
  if (Object.hasOwn(record, "$bigint")) {
    if (
      Object.keys(record).length !== 1 ||
      typeof record.$bigint !== "string" ||
      !/^-?(0|[1-9]\d*)$/.test(record.$bigint)
    )
      throw new Error("Unsupported account number encoding");
    return BigInt(record.$bigint);
  }
  if (Object.hasOwn(record, "$bytes")) {
    if (Object.keys(record).length !== 1 || typeof record.$bytes !== "string")
      throw new Error("Unsupported account byte encoding");
    return base64ToBytes(record.$bytes);
  }
  // Defined, never assigned: a "__proto__" key stays data.
  return Object.fromEntries(
    Object.keys(record).map((key) => [key, revive(record[key], depth + 1)]),
  );
}

export function bytesToBase64(bytes: Uint8Array) {
  let text = "";
  for (let offset = 0; offset < bytes.length; offset += 32_768)
    text += String.fromCharCode(...bytes.subarray(offset, offset + 32_768));
  return btoa(text);
}

/** Standard padded base64 only: any other spelling of the same bytes is refused. */
export function base64ToBytes(value: string) {
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value))
    throw new Error("Unsupported account byte encoding");
  const bytes = Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
  if (bytesToBase64(bytes) !== value)
    throw new Error("Unsupported account byte encoding");
  return bytes;
}

const forbidden = new Set(["__proto__", "prototype", "constructor"]);

/**
 * Canonical JSON: object keys sorted by UTF-16 code units, no whitespace, numbers as JavaScript
 * prints them. Digests and deterministic merges compare this form.
 */
export function canonical(value: unknown, depth = 0): string {
  if (depth > 100) throw new Error("Account data is nested too deeply");
  if (value === null || typeof value === "boolean" || typeof value === "string")
    return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value))
    return JSON.stringify(value);
  if (Array.isArray(value))
    return `[${value.map((item) => canonical(item, depth + 1)).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .sort()
      .map((key) => {
        if (forbidden.has(key)) throw new Error("Invalid account property");
        return `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key], depth + 1)}`;
      })
      .join(",")}}`;
  }
  throw new Error("Invalid account value");
}

/** SHA-256 of the canonical JSON of tagged JSON. */
export const accountDigest = (value: unknown) =>
  utils.sha256(utils.toUtf8Bytes(canonical(value)));
