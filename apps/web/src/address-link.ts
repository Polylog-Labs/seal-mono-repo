import { looksLikeSealAddress, parsePaymentAddress } from "./files";
import { appLinkPath, shareBase } from "./network";

function sendLink(address: string, base: string) {
  // No deployment: the address works on every network, so the sender pays on
  // whichever network they are using.
  const url = new URL("/", shareBase(base));
  url.hash = `send=${address}`;
  return url.href;
}

/** A link that opens Send privately with `address` filled in, on any network. */
export function addressLink(address: string, base = window.location.href) {
  parsePaymentAddress(address);
  return sendLink(address, base);
}

/** The address in a link, in its text form. */
export function readAddressLink(hash: string): string | null {
  if (!hash.startsWith("#send=")) return null;
  if (hash.length > 4096)
    throw new Error("This SEAL address link is too large.");
  let address: string;
  try {
    address = decodeURIComponent(hash.slice(6)).trim();
  } catch {
    throw new Error("This SEAL address link is incomplete or invalid.");
  }
  parsePaymentAddress(address);
  return address;
}

/**
 * The address in pasted or scanned text, in its text form. QR content is read as data only:
 * scanning must never navigate to its URL.
 */
export function scanAddress(value: string): string {
  const input = value.trim();
  if (looksLikeSealAddress(input)) {
    parsePaymentAddress(input);
    return input;
  }
  if (input.length > 4096) throw new Error("This QR code is too large.");
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error("Scan a SEAL address QR code.");
  }
  if (!["https:", "http:"].includes(url.protocol) || !appLinkPath(url.pathname))
    throw new Error("Scan a SEAL address QR code.");
  const address = readAddressLink(url.hash);
  if (!address)
    throw new Error("This QR code does not contain a SEAL address.");
  return address;
}
