// The address QR codes compared here. All data is throwaway: it comes from a
// seeded generator, and no candidate is an address the app accepts.
import QRCode from "qrcode";

export type Level = "L" | "M";
export interface Candidate {
  id: string;
  label: string;
  level: Level;
  text: string;
}

/** Deterministic throwaway bytes (mulberry32). Never use for keys. */
export function randomSource(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let x = Math.imul(state ^ (state >>> 15), state | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 2 ** 32;
  };
}
let random = randomSource(277);
const bytes = (length: number) =>
  Uint8Array.from({ length }, () => Math.floor(random() * 256));

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function base32(data: Uint8Array) {
  let bits = 0,
    value = 0,
    out = "";
  for (const byte of data) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(value >>> bits) & 31];
    }
    value &= (1 << bits) - 1;
  }
  return bits ? out + ALPHABET[(value << (5 - bits)) & 31] : out;
}
const base64url = (data: Uint8Array) => Buffer.from(data).toString("base64url");

const LINK = "https://app.sealpool.app/#send=";
const digits = (length: number) =>
  Array.from({ length }, (_, i) =>
    i ? Math.floor(random() * 10) : 1 + Math.floor(random() * 9),
  ).join("");
const hex = (length: number) => Buffer.from(bytes(length)).toString("hex");

/**
 * Today's address: base64url JSON, as `paymentAddress` in apps/web/src/files.ts
 * writes it. The checksum is random, so the app refuses the code.
 */
function today(precommitment: boolean) {
  const json = JSON.stringify({
    spend: digits(77).replace(/^./, "1"),
    view: `0x${hex(32)}`,
    ...(precommitment ? { pre: digits(77).replace(/^./, "1") } : {}),
    checksum: hex(4),
  });
  return `${LINK}${encodeURIComponent(`seal.${base64url(Buffer.from(json))}`)}`;
}

/** Scheme ID (1) | encryption key | spend key hash (32) | [precommitment (32)] | checksum (4). */
function postQuantum(
  keyBytes: number,
  precommitment: boolean,
  encoding: "base32" | "base64url",
) {
  const data = bytes(1 + keyBytes + 32 + (precommitment ? 32 : 0) + 4);
  return `${LINK}seal.${encoding === "base32" ? base32(data) : base64url(data)}`;
}

const XWING = 1216;
const MLKEM1024 = 1568;
/** Every candidate, with throwaway data from `seed`. */
export function candidates(seed = 277): Candidate[] {
  random = randomSource(seed);
  const payloads: [string, string, string][] = [
  ["today", "Today's address, no precommitment", today(false)],
  ["today-pre", "Today's address", today(true)],
  ["xwing-b32", "X-Wing, base32, no precommitment", postQuantum(XWING, false, "base32")],
  ["xwing-pre-b32", "X-Wing, base32", postQuantum(XWING, true, "base32")],
  ["xwing-b64", "X-Wing, base64url, no precommitment", postQuantum(XWING, false, "base64url")],
  ["xwing-pre-b64", "X-Wing, base64url", postQuantum(XWING, true, "base64url")],
  ["mlkem1024-b32", "ML-KEM-1024, base32, no precommitment", postQuantum(MLKEM1024, false, "base32")],
  ["mlkem1024-pre-b32", "ML-KEM-1024, base32", postQuantum(MLKEM1024, true, "base32")],
  ["mlkem1024-pre-b64", "ML-KEM-1024, base64url", postQuantum(MLKEM1024, true, "base64url")],
];
  return payloads.flatMap(([id, label, text]) =>
  (["L", "M"] as const).map((level) => ({
    id: `${id}-${level}`,
    label: `${label}, level ${level}`,
    level,
    text,
  })),
);
}
export const candidate = (id: string, seed?: number) => {
  const found = candidates(seed).find((entry) => entry.id === id);
  if (!found) throw new Error(`Unknown candidate ${id}`);
  return found;
};
export const matrix = ({ text, level }: Pick<Candidate, "text" | "level">) =>
  QRCode.create(text, { errorCorrectionLevel: level });

// Run directly to print the size table.
if (import.meta.main)
  for (const entry of candidates()) {
    const { modules, version, segments } = matrix(entry);
    console.log(
      [
        entry.id,
        `${entry.text.length} characters`,
        `version ${version}`,
        `${modules.size} modules`,
        `modes ${segments.map(({ mode }) => mode.id).join("+")}`,
        `${(280 / (modules.size + 8)).toFixed(2)} CSS px per module at 280 px`,
      ].join(" | "),
    );
  }
