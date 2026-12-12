/**
 * A SEAL address as QR codes shown in turn (SPEC §4.13, "QR code"). The address is 1,226 bytes:
 * as one code its link needs version 31, 141 modules a side, which a laptop camera cannot resolve
 * on a phone's screen. So the app shows the bytes in parts, each a version-12 code at level M (65
 * modules a side), and SEAL's own scanner collects them in any order.
 *
 * A frame is the QR code's byte-mode content:
 *
 * | Bytes | Field |
 * |---|---|
 * | 2 | tag `SQ` (`0x53 0x51`) |
 * | 1 | format version, `0x01` |
 * | 1 | part index, from 0 |
 * | 1 | part count, 1 to 255 |
 * | 4 | id: `keccak256("SEAL QR" ‖ payload)[0..4]` |
 * | rest | the part: `payload[index·size, (index+1)·size)`, `size = ⌈length / count⌉` |
 *
 * Version 1 carries one SEAL address's 1,226 bytes, in 5 parts of at most 246 bytes.
 */
import { keccak_256 } from "@noble/hashes/sha3.js";
import { concatBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import {
  SEAL_ADDRESS_BYTES,
  decodeAddressBytes,
  encodeAddressBytes,
} from "@seal-pool/sdk/stark";
import { parsePaymentAddress } from "./files";
import { en } from "../../shared/i18n/core.ts";

export const FRAME_TAG = [0x53, 0x51] as const;
export const FRAME_VERSION = 1;
export const FRAME_HEADER_BYTES = 9;
/** The byte capacity of a version-12 QR code at error correction level M. */
export const MAX_FRAME_BYTES = 287;
export const FRAME_ERROR_CORRECTION = "M";
/** How long each frame shows, in milliseconds: five a second. */
export const FRAME_INTERVAL_MS = 200;
const ID_DOMAIN = utf8ToBytes("SEAL QR");

const DAMAGED = en(
  "This QR code is damaged. Hold the camera steady on the code.",
);

/** The 4-byte id that ties a payload's frames together and checks the assembled payload. */
export function frameId(payload: Uint8Array) {
  return keccak_256(concatBytes(ID_DOMAIN, payload)).subarray(0, 4);
}

/** The frames of `payload`: as few as keep each within `MAX_FRAME_BYTES`. */
export function splitFrames(payload: Uint8Array): Uint8Array[] {
  if (payload.length === 0) throw new Error("A QR payload is not empty");
  const room = MAX_FRAME_BYTES - FRAME_HEADER_BYTES;
  const count = Math.ceil(payload.length / room);
  if (count > 255) throw new Error("A QR payload is at most 255 frames");
  const size = Math.ceil(payload.length / count);
  const id = frameId(payload);
  return Array.from({ length: count }, (_, index) => {
    const part = payload.subarray(index * size, (index + 1) * size);
    const frame = new Uint8Array(FRAME_HEADER_BYTES + part.length);
    frame.set(FRAME_TAG, 0);
    frame[2] = FRAME_VERSION;
    frame[3] = index;
    frame[4] = count;
    frame.set(id, 5);
    frame.set(part, FRAME_HEADER_BYTES);
    return frame;
  });
}

/** Whether a scanned code's bytes are a SEAL frame of any version. */
export function isFrame(bytes: Uint8Array) {
  return bytes[0] === FRAME_TAG[0] && bytes[1] === FRAME_TAG[1];
}

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

export type FrameRead =
  | { payload: Uint8Array }
  | { read: number; count: number };

/**
 * Collects one payload's frames, in any order and with repeats. A frame of another payload starts
 * over with that payload: the code in front of the camera wins. A payload whose id does not match
 * is dropped whole, and collecting starts again.
 */
export class FrameReader {
  private id = "";
  private parts = new Map<number, Uint8Array>();
  private count = 0;

  /** Reads one frame; throws what to tell the person if it is unusable. */
  read(frame: Uint8Array): FrameRead {
    if (!isFrame(frame)) throw new Error(DAMAGED);
    if (frame[2] !== FRAME_VERSION)
      throw new Error(
        en(
          "This QR code is from a newer version of SEAL. Update the app, or paste the address.",
        ),
      );
    const [index, count] = [frame[3], frame[4]];
    if (frame.length <= FRAME_HEADER_BYTES || count === 0 || index >= count)
      throw new Error(DAMAGED);
    const id = hex(frame.subarray(5, FRAME_HEADER_BYTES));
    if (id !== this.id || count !== this.count) {
      this.id = id;
      this.count = count;
      this.parts.clear();
    }
    this.parts.set(index, frame.slice(FRAME_HEADER_BYTES));
    if (this.parts.size < count) return { read: this.parts.size, count };
    const payload = concatBytes(
      ...Array.from({ length: count }, (_, at) => this.parts.get(at)!),
    );
    this.parts.clear();
    if (hex(frameId(payload)) !== id) {
      this.id = "";
      throw new Error(
        en(
          "These QR codes did not fit together. Keep the camera on the code to read it again.",
        ),
      );
    }
    return { payload };
  }
}

/** The frames that show `address`. */
export function addressFrames(address: string): Uint8Array[] {
  parsePaymentAddress(address);
  return splitFrames(decodeAddressBytes(address));
}

/** The address in an assembled payload, checked as a pasted one is. */
export function frameAddress(payload: Uint8Array): string {
  if (payload.length !== SEAL_ADDRESS_BYTES)
    throw new Error(en("This QR code does not contain a SEAL address."));
  const address = encodeAddressBytes(payload);
  parsePaymentAddress(address);
  return address;
}
