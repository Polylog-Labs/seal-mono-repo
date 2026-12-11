// SPDX-License-Identifier: MIT
/**
 * The SEAL address (docs/hash-based/SPEC.md §4.13, "SEAL addresses"): what a payer needs to pay an
 * account either way. Its 1,226 bytes are
 *
 * | Bytes | Field |
 * |---|---|
 * | 1 | suite, `0x02` (X-Wing) |
 * | 32 | `pk`, eight big-endian KoalaBear elements: the owner of every payment to the address |
 * | 1,189 | the X-Wing viewing key, packed (`packAddressViewingKey`): every memo is sealed to it |
 * | 4 | `keccak256("SEAL address" ‖ the 1,222 bytes before)[0..4]` |
 *
 * and its text is `paymentAddressFormat.ts`'s. It holds no precommitment: a direct payer draws a
 * fresh blind for each payment and sends it in the memo (role 6), so equal payments to one address
 * get unrelated commitments.
 */
import { keccak_256 } from "@noble/hashes/sha3.js";
import {
  bytesToHex,
  concatBytes,
  hexToBytes,
  utf8ToBytes,
} from "@noble/hashes/utils.js";
import {
  PACKED_VIEWING_KEY_BYTES,
  SEAL_ADDRESS_BYTES,
  SealAddressError,
  decodeAddressBytes,
  encodeAddressBytes,
  packAddressViewingKey,
  unpackAddressViewingKey,
} from "../paymentAddressFormat.js";
import { isXWingPublicKey } from "../xwing.js";

/** The address bytes' first byte: X-Wing, the envelope's suite. */
export const SEAL_ADDRESS_SUITE = 0x02;
const CHECKSUM_DOMAIN = utf8ToBytes("SEAL address");
const PK = 1;
const VIEWING_KEY = PK + 32;
const CHECKSUM = VIEWING_KEY + PACKED_VIEWING_KEY_BYTES;
/** KoalaBear's modulus. */
const P = 0x7f000001;

/** A decoded SEAL address. `pk` is 32-byte lowercase 0x hex. */
export interface SealAddress {
  pk: string;
  viewingKey: Uint8Array;
}

const word = (value: string, name: string) => {
  const bytes = hexToBytes(value.startsWith("0x") ? value.slice(2) : value);
  if (bytes.length !== 32) throw new Error(`${name} is 32 bytes`);
  return bytes;
};
/** Eight big-endian 32-bit words, each a canonical KoalaBear element. */
const canonical = (bytes: Uint8Array) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < 32; i += 4) if (view.getUint32(i) >= P) return false;
  return true;
};
const checksum = (body: Uint8Array) =>
  keccak_256(concatBytes(CHECKSUM_DOMAIN, body)).subarray(0, 4);

/** The text of an address; throws on a key that no address can hold. */
export function encodeSealAddress(address: SealAddress): string {
  const pk = word(address.pk, "pk");
  if (!canonical(pk)) throw new SealAddressError("field");
  if (!isXWingPublicKey(address.viewingKey))
    throw new SealAddressError("key");
  const bytes = new Uint8Array(SEAL_ADDRESS_BYTES);
  bytes[0] = SEAL_ADDRESS_SUITE;
  bytes.set(pk, PK);
  bytes.set(packAddressViewingKey(address.viewingKey), VIEWING_KEY);
  bytes.set(checksum(bytes.subarray(0, CHECKSUM)), CHECKSUM);
  return encodeAddressBytes(bytes);
}

/**
 * Reads a SEAL address, checking its text (prefix, length, letters, the Luhn check letter, each
 * block's range), then its bytes (suite, checksum, canonical `pk`, a valid X-Wing key). A refusal
 * is a `SealAddressError` naming the first check that failed.
 */
export function decodeSealAddress(text: string): SealAddress {
  const bytes = decodeAddressBytes(text);
  if (bytes[0] !== SEAL_ADDRESS_SUITE) throw new SealAddressError("suite");
  const expected = checksum(bytes.subarray(0, CHECKSUM));
  if (expected.some((byte, i) => byte !== bytes[CHECKSUM + i]))
    throw new SealAddressError("checksum");
  const pk = bytes.subarray(PK, VIEWING_KEY);
  if (!canonical(pk)) throw new SealAddressError("field");
  const viewingKey = unpackAddressViewingKey(
    bytes.subarray(VIEWING_KEY, CHECKSUM),
  );
  if (!isXWingPublicKey(viewingKey)) throw new SealAddressError("key");
  return { pk: `0x${bytesToHex(pk)}`, viewingKey };
}
