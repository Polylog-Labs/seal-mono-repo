import { en } from "../../shared/i18n/core";
import { concat, decodeBase64, encodeBase64, hexlify } from "ethers";

export const COMPACT_PAYMENT_VERSION = 3;

export function encodeLinkBytes(parts: readonly (Uint8Array | string)[]) {
  return encodeBase64(concat(parts))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

export function decodeLinkBytes(code: string) {
  if (!/^[A-Za-z0-9_-]+$/.test(code)) throw new Error("Invalid link encoding");
  return decodeBase64(code.replaceAll("-", "+").replaceAll("_", "/"));
}

export const UNSUPPORTED_LINK = en(
  "This version of SEAL can’t read this payment link. Ask the sender for a new one.",
);

/** The version-specific readers choose each field's width. Integers are big-endian. */
export class PaymentLinkReader {
  private at = 0;
  constructor(private readonly bytes: Uint8Array) {}

  take(length: number) {
    const end = this.at + length;
    if (end > this.bytes.length) throw new Error("Incomplete link field");
    const field = this.bytes.slice(this.at, end);
    this.at = end;
    return field;
  }

  uint(length: number) {
    return BigInt(hexlify(this.take(length)));
  }

  finish() {
    if (this.at !== this.bytes.length)
      throw new Error("Unexpected link fields");
  }
}
