import * as utils from "ethers";
import { en } from "../../shared/i18n/core.ts";
import {
  SEAL_ADDRESS_PREFIX,
  SealAddressError,
  decodeSealAddress,
  encodeSealAddress,
  type SealAddressProblem,
} from "@seal-pool/sdk/stark";

/**
 * A SEAL address (SPEC §4.13): the owner's key (`spendKeyHash`, the account's `pk`), its viewing
 * key, and the precommitment a direct payment pays.
 */
export interface ParsedPaymentAddress {
  spendKeyHash: bigint;
  viewingPublicKey: Uint8Array;
}

/** Whether `text` is meant as a SEAL address: it starts with `SEAL_`. */
export function looksLikeSealAddress(text: string) {
  return text.trim().startsWith(SEAL_ADDRESS_PREFIX);
}

/**
 * An address saved by an earlier version: `0x` and the hex of a key and a viewing key, or
 * `direct_` and a one-time request. Contacts and history keep it as it is, but nothing is ever
 * paid to it. No input takes one.
 */
export function isLegacyPaymentAddress(text: string) {
  return /^(direct_)?0x[0-9a-f]{2496}$/i.test(text);
}

/** The text of a parsed address. */
export function paymentAddress(parsed: ParsedPaymentAddress): string {
  return encodeSealAddress({
    pk: utils.toBeHex(parsed.spendKeyHash, 32),
    viewingKey: parsed.viewingPublicKey,
  });
}

const notAnAddress = en(
  "Paste the recipient’s SEAL address, available in Receive. It starts with SEAL_. A wallet address alone cannot receive a private transfer.",
);
/** An earlier version's address, as a contact or a paste. */
export const LEGACY_ADDRESS_PROBLEM = en(
  "This is an address from an earlier version of SEAL. Ask them for their new SEAL address: it starts with SEAL_.",
);
const PROBLEMS: Record<SealAddressProblem, string> = {
  prefix: notAnAddress,
  length: en(
    "This SEAL address is incomplete. Copy or scan the complete address again.",
  ),
  alphabet: en(
    "A SEAL address has only letters after SEAL_. Copy or scan the complete address again.",
  ),
  check: en(
    "This SEAL address has a typo: its check letter doesn’t match. Copy or scan the complete address again.",
  ),
  block: en(
    "This SEAL address is damaged. Copy or scan the complete address again.",
  ),
  suite: en(
    "This SEAL address is from a newer version of SEAL. Update the app to pay it.",
  ),
  checksum: en(
    "This SEAL address is damaged: its checksum doesn’t match. Copy or scan the complete address again.",
  ),
  field: en(
    "This SEAL address holds an invalid key. Copy or scan the complete address again.",
  ),
  key: en(
    "This SEAL address holds an invalid viewing key. Copy or scan the complete address again.",
  ),
};

function readPaymentAddress(value: string): ParsedPaymentAddress {
  // Letters only after the prefix: a line break or a space pasted inside is never part of it.
  const text = value.replace(/\s+/g, "");
  if (isLegacyPaymentAddress(text)) throw new Error(LEGACY_ADDRESS_PROBLEM);
  try {
    const { pk, viewingKey } = decodeSealAddress(text);
    return { spendKeyHash: BigInt(pk), viewingPublicKey: viewingKey };
  } catch (error) {
    if (error instanceof SealAddressError)
      throw new Error(PROBLEMS[error.problem]);
    throw error;
  }
}

// Lists, names and pictures read the same addresses over and over, and a key check takes
// milliseconds. Addresses are public, so they can be remembered.
const MAX_REMEMBERED = 2048;
const remembered = new Map<string, ParsedPaymentAddress>();
/** A caller that writes to its key must not change a later reader's. */
const copyOf = (parsed: ParsedPaymentAddress): ParsedPaymentAddress => ({
  ...parsed,
  viewingPublicKey: parsed.viewingPublicKey.slice(),
});
/** Reads a SEAL address, or throws what to tell the person. */
export function parsePaymentAddress(value: string): ParsedPaymentAddress {
  const known = remembered.get(value);
  if (known) return copyOf(known);
  const parsed = readPaymentAddress(value);
  if (remembered.size >= MAX_REMEMBERED)
    remembered.delete(remembered.keys().next().value!);
  remembered.set(value, parsed);
  return copyOf(parsed);
}
/** Whether two addresses name the same owner. */
export function sameAddressOwner(a: string, b: string) {
  try {
    const left = parsePaymentAddress(a),
      right = parsePaymentAddress(b);
    return (
      left.spendKeyHash === right.spendKeyHash &&
      utils.hexlify(left.viewingPublicKey) ===
        utils.hexlify(right.viewingPublicKey)
    );
  } catch {
    return false;
  }
}
/** On Apple platforms the shell reports the outcome of the system save
 * dialog or share sheet. Browsers only expose the request. */
export async function downloadText(
  filename: string,
  text: string | Uint8Array,
  type = "application/json",
) {
  const url = URL.createObjectURL(new Blob([text as BlobPart], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  const start = () => {
    document.body.append(link);
    link.click();
    link.remove();
  };
  if (import.meta.env.VITE_SHELL === "app") {
    try {
      const { exportFile } = await import("./platform/native");
      const status = await exportFile(url, start);
      if (status === "completed") return;
      if (status === "cancelled")
        throw new DOMException(en("Saving cancelled."), "AbortError");
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error;
    } finally {
      URL.revokeObjectURL(url);
    }
    throw new Error(en("Couldn’t save the file. Try again."));
  }
  // Some mobile browsers preview PDFs despite the download attribute.
  // Keep that preview out of the wallet tab so it doesn't close the account.
  if (type === "application/pdf") {
    link.target = "_blank";
    link.rel = "noopener noreferrer";
  }
  start();
  // Chrome on iPhone reads the file only once its download prompt is accepted, which can take a
  // person longer than a second: revoked sooner, the saved file is empty or missing.
  setTimeout(() => URL.revokeObjectURL(url), 120_000);
}

const downloadDateFormat = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});
const downloadDate = (at: number) =>
  downloadDateFormat.format(at).replace(",", "").replaceAll(" ", "-");

export function datedDownloadName(
  kind: "account" | "transfer",
  label: string | undefined,
  at: number,
  extension: "pdf" | "json" | "sealpayment",
) {
  const trimmed = label
    ?.normalize("NFKC")
    .replace(/[^\p{L}\p{M}\p{N}_-]+/gu, "-")
    .replace(/^[-_]+|[-_]+$/g, "");
  const safeLabel = trimmed && [...trimmed].slice(0, 40).join("");
  return `seal-${kind}-${safeLabel || (kind === "account" ? "Account" : "Payment")}-${downloadDate(at)}.${extension}`;
}

export function transferFilename(
  date: number,
  asset: string,
  amount: bigint,
  decimals: number,
) {
  const symbol = asset.replace(/[^a-z0-9]/gi, "").slice(0, 16) || "asset";
  const value = utils.formatUnits(amount, decimals).replace(/\.0$/, "");
  return `seal-transfer-${symbol}-${value}-${downloadDate(date)}.json`;
}
