// An address's QR codes shown in turn (SPEC §4.13, "QR code"), against the published vectors,
// docs/public/spec/seal-address-qr-vectors.json. `SEAL_WRITE_ADDRESS_QR_VECTORS=1` rewrites the
// file from this code.
import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import QRCode from "qrcode";
import jsQR from "jsqr";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import {
  FRAME_ERROR_CORRECTION,
  FRAME_HEADER_BYTES,
  FRAME_INTERVAL_MS,
  FRAME_VERSION,
  FrameReader,
  MAX_FRAME_BYTES,
  addressFrames,
  frameAddress,
  frameId,
  isFrame,
  splitFrames,
} from "./address-qr";
import { addressLink } from "./address-link";
import {
  OTHER_VECTOR_ADDRESS,
  VECTOR_ADDRESS,
} from "../test-support/payment-recipient";

const VECTORS = new URL(
  "../../../docs/public/spec/seal-address-qr-vectors.json",
  import.meta.url,
);

/** Reads `frames` in the given order; the result of the last one. */
function readAll(frames: Uint8Array[], reader = new FrameReader()) {
  let last;
  for (const frame of frames) last = reader.read(frame);
  return last!;
}

const assembled = (frames: Uint8Array[]) => {
  const read = readAll(frames);
  if (!("payload" in read)) throw new Error("incomplete");
  return frameAddress(read.payload);
};

describe("splitting", () => {
  const frames = addressFrames(VECTOR_ADDRESS);
  it("shows an address as five version-12 codes at level M", () => {
    expect(frames).toHaveLength(5);
    const id = frames[0].subarray(5, FRAME_HEADER_BYTES);
    frames.forEach((frame, index) => {
      expect([...frame.subarray(0, 5)]).toEqual([0x53, 0x51, 1, index, 5]);
      expect(frame.subarray(5, FRAME_HEADER_BYTES)).toEqual(id);
      expect(frame.length).toBeLessThanOrEqual(MAX_FRAME_BYTES);
      const code = QRCode.create([{ data: frame, mode: "byte" }], {
        errorCorrectionLevel: FRAME_ERROR_CORRECTION,
      });
      // The last part is shorter: it would fit version 11, and is drawn at the others' 12.
      expect(code.version).toBe(index < 4 ? 12 : 11);
    });
    expect(frames.map((frame) => frame.length)).toEqual([
      255, 255, 255, 255, 251,
    ]);
    // The capacity is version 12's: one byte more needs version 13.
    const over = new Uint8Array(MAX_FRAME_BYTES + 1);
    const version = (data: Uint8Array) =>
      QRCode.create([{ data, mode: "byte" }], {
        errorCorrectionLevel: FRAME_ERROR_CORRECTION,
      }).version;
    expect(version(over.subarray(1))).toBe(12);
    expect(version(over)).toBe(13);
    // One code of the address's link, before: version 31.
    expect(
      QRCode.create(addressLink(VECTOR_ADDRESS, "https://app.sealpool.app"), {
        errorCorrectionLevel: "L",
      }).version,
    ).toBe(31);
  });
  it("keeps a payload that fits one code as one static code", () => {
    const small = splitFrames(new Uint8Array(MAX_FRAME_BYTES - 9).fill(7));
    expect(small).toHaveLength(1);
    expect([...small[0].subarray(0, 5)]).toEqual([0x53, 0x51, 1, 0, 1]);
    expect(splitFrames(new Uint8Array(MAX_FRAME_BYTES - 8))).toHaveLength(2);
  });
  it("cycles every code more than once a second", () => {
    expect(frames.length * FRAME_INTERVAL_MS).toBeLessThanOrEqual(1000);
  });
});

describe("collecting", () => {
  const frames = addressFrames(VECTOR_ADDRESS);
  const other = addressFrames(OTHER_VECTOR_ADDRESS);
  it("assembles the frames in any order, with repeats", () => {
    expect(assembled(frames)).toBe(VECTOR_ADDRESS);
    expect(assembled([...frames].reverse())).toBe(VECTOR_ADDRESS);
    const [a, b, c, d, e] = frames;
    const reader = new FrameReader();
    expect(reader.read(c)).toEqual({ read: 1, count: 5 });
    expect(reader.read(c)).toEqual({ read: 1, count: 5 });
    expect(reader.read(a)).toEqual({ read: 2, count: 5 });
    expect(readAll([e, a, d], reader)).toEqual({ read: 4, count: 5 });
    const done = reader.read(b);
    expect("payload" in done && frameAddress(done.payload)).toBe(
      VECTOR_ADDRESS,
    );
    // Then it starts over.
    expect(reader.read(a)).toEqual({ read: 1, count: 5 });
  });
  it("never mixes two addresses' codes: the latest code starts over", () => {
    const reader = new FrameReader();
    readAll(frames.slice(0, 4), reader);
    expect(reader.read(other[4])).toEqual({ read: 1, count: 5 });
    expect(readAll(frames.slice(0, 4), reader)).toEqual({ read: 4, count: 5 });
    const done = reader.read(frames[4]);
    expect("payload" in done && frameAddress(done.payload)).toBe(
      VECTOR_ADDRESS,
    );
    expect(assembled([...other.slice(2), ...frames, ...other])).toBe(
      OTHER_VECTOR_ADDRESS,
    );
  });
  it("refuses a part of another payload under this one's id, then reads again", () => {
    const forged = frames[2].slice();
    forged.set(other[2].subarray(FRAME_HEADER_BYTES), FRAME_HEADER_BYTES);
    const reader = new FrameReader();
    expect(() =>
      readAll([frames[0], frames[1], forged, frames[3], frames[4]], reader),
    ).toThrow("did not fit together");
    expect(readAll(frames.slice(0, 4), reader)).toEqual({ read: 4, count: 5 });
    const done = reader.read(frames[4]);
    expect("payload" in done && frameAddress(done.payload)).toBe(
      VECTOR_ADDRESS,
    );
  });
  it("refuses a corrupted frame", () => {
    for (const at of [FRAME_HEADER_BYTES, 100, frames[1].length - 1]) {
      const corrupted = frames[1].slice();
      corrupted[at] ^= 1;
      expect(() => readAll([frames[0], corrupted, ...frames.slice(2)])).toThrow(
        "did not fit together",
      );
    }
    const header = (at: number, value: number) => {
      const frame = frames[0].slice();
      frame[at] = value;
      return frame;
    };
    expect(isFrame(header(0, 0x54))).toBe(false);
    expect(() => new FrameReader().read(header(0, 0x54))).toThrow("damaged");
    expect(() => new FrameReader().read(header(2, 2))).toThrow("newer version");
    expect(() => new FrameReader().read(header(4, 0))).toThrow("damaged");
    expect(() => new FrameReader().read(header(3, 5))).toThrow("damaged");
    expect(() =>
      new FrameReader().read(frames[0].subarray(0, FRAME_HEADER_BYTES)),
    ).toThrow("damaged");
  });
  it("checks the assembled address as a pasted one", () => {
    const damaged = frameBytes(VECTOR_ADDRESS);
    damaged[1225] ^= 1;
    const forged = splitFrames(damaged);
    const read = readAll(forged);
    expect(() => "payload" in read && frameAddress(read.payload)).toThrow(
      "checksum",
    );
    const short = readAll(splitFrames(damaged.subarray(1)));
    expect(() => "payload" in short && frameAddress(short.payload)).toThrow(
      "does not contain a SEAL address",
    );
  });
});

/**
 * A code filmed by a camera: `size` pixels wide, quiet zone included, turned by `angle`, sampled
 * 3×3 per pixel and blurred, on a grey frame. Dark modules are 50, light ones 190.
 */
function film(code: QRCode.QRCode, size: number, angle: number) {
  const { modules } = code;
  const quiet = 4;
  const total = modules.size + 2 * quiet;
  const side = Math.ceil(size * 1.5);
  const pixel = size / total;
  const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
  const plain = new Float32Array(side * side);
  for (let y = 0; y < side; y++)
    for (let x = 0; x < side; x++) {
      let sum = 0;
      for (let sy = 0; sy < 3; sy++)
        for (let sx = 0; sx < 3; sx++) {
          const [px, py] = [
            x + (sx + 0.5) / 3 - side / 2,
            y + (sy + 0.5) / 3 - side / 2,
          ];
          const col =
            Math.floor((cos * px + sin * py) / pixel + total / 2) - quiet;
          const row =
            Math.floor((-sin * px + cos * py) / pixel + total / 2) - quiet;
          const dark =
            row >= 0 &&
            col >= 0 &&
            row < modules.size &&
            col < modules.size &&
            modules.get(row, col);
          sum += dark ? 50 : 190;
        }
      plain[y * side + x] = sum / 9;
    }
  const kernel = [0.1, 0.8, 0.1];
  const pixels = new Uint8ClampedArray(side * side * 4).fill(255);
  for (let y = 0; y < side; y++)
    for (let x = 0; x < side; x++) {
      let value = 0;
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const [sx, sy] = [
            Math.min(side - 1, Math.max(0, x + dx)),
            Math.min(side - 1, Math.max(0, y + dy)),
          ];
          value += plain[sy * side + sx] * kernel[dx + 1] * kernel[dy + 1];
        }
      const at = (y * side + x) * 4;
      pixels[at] = pixels[at + 1] = pixels[at + 2] = value;
    }
  return jsQR(pixels, side, side, { inversionAttempts: "dontInvert" });
}

it("reads the codes through the camera decoder at a webcam's resolution, where one code of the link does not", () => {
  // 240 pixels: an iPhone's 280-point code filmed by a 720p laptop camera about 20 cm away. The
  // link's one code needs about twice the pixels, so half the distance, inside a webcam's focus.
  const size = 240;
  const reader = new FrameReader();
  let read;
  for (const [index, frame] of addressFrames(VECTOR_ADDRESS).entries()) {
    const code = QRCode.create([{ data: frame, mode: "byte" }], {
      errorCorrectionLevel: FRAME_ERROR_CORRECTION,
      version: 12,
    });
    const result = film(code, size, 0.03 * index);
    expect(result, `frame ${index}`).toBeTruthy();
    read = reader.read(Uint8Array.from(result!.binaryData));
  }
  expect(read && "payload" in read && frameAddress(read.payload)).toBe(
    VECTOR_ADDRESS,
  );
  const link = QRCode.create(
    addressLink(VECTOR_ADDRESS, "https://app.sealpool.app"),
    { errorCorrectionLevel: "L" },
  );
  for (const angle of [0, 0.03, 0.06, 0.09, 0.12])
    expect(film(link, size, angle)).toBeNull();
}, 30_000);

/** The published vectors, from this code. */
function vectors() {
  const addresses = [VECTOR_ADDRESS, OTHER_VECTOR_ADDRESS].map((address) => ({
    address,
    id: bytesToHex(frameId(frameBytes(address))),
    frames: addressFrames(address).map(bytesToHex),
  }));
  const first = addressFrames(VECTOR_ADDRESS);
  const edit = (frame: Uint8Array, at: number, value: number) => {
    const copy = frame.slice();
    copy[at] = value;
    return bytesToHex(copy);
  };
  const flipped = first[1].slice();
  flipped[FRAME_HEADER_BYTES] ^= 1;
  return {
    about:
      "SEAL address QR frames (docs/hash-based/SPEC.md §4.13, \"QR code\"). Written by apps/web/src/address-qr.test.ts (SEAL_WRITE_ADDRESS_QR_VECTORS=1) and checked by it. Each frame is one QR code's byte-mode content, as hex. The addresses are seal-address-vectors.json's.",
    notice: "Public synthetic test data. Never use these keys with funds.",
    format: {
      tag: "SQ",
      version: FRAME_VERSION,
      header: [
        { field: "tag", bytes: 2, value: "5351" },
        { field: "version", bytes: 1, value: FRAME_VERSION },
        { field: "index", bytes: 1 },
        { field: "count", bytes: 1 },
        {
          field: "id",
          bytes: 4,
          value: 'keccak256("SEAL QR" ‖ payload)[0..4]',
        },
      ],
      part: "payload[index·size, (index+1)·size), size = ⌈length / count⌉",
      maxFrameBytes: MAX_FRAME_BYTES,
      count: "⌈length / (maxFrameBytes − 9)⌉",
      qr: {
        mode: "byte",
        errorCorrection: FRAME_ERROR_CORRECTION,
        version: 12,
      },
      intervalMs: FRAME_INTERVAL_MS,
    },
    addresses,
    rejectedFrames: [
      { name: "tag", frame: edit(first[0], 0, 0x54), error: "not a frame" },
      {
        name: "version",
        frame: edit(first[0], 2, 2),
        error: "unsupported version",
      },
      { name: "count zero", frame: edit(first[0], 4, 0), error: "damaged" },
      {
        name: "index past count",
        frame: edit(first[0], 3, 5),
        error: "damaged",
      },
      {
        name: "no part",
        frame: bytesToHex(first[0].subarray(0, FRAME_HEADER_BYTES)),
        error: "damaged",
      },
    ],
    rejectedSets: [
      {
        name: "a part changed: the id does not match",
        frames: [first[0], flipped, ...first.slice(2)].map(bytesToHex),
      },
    ],
  };
}

/** The address's bytes, from its frames' parts. */
function frameBytes(address: string) {
  return Uint8Array.from(
    addressFrames(address).flatMap((frame) => [
      ...frame.subarray(FRAME_HEADER_BYTES),
    ]),
  );
}

it("matches the published vectors", () => {
  const expected = vectors();
  if (process.env.SEAL_WRITE_ADDRESS_QR_VECTORS === "1")
    writeFileSync(VECTORS, `${JSON.stringify(expected, null, 2)}\n`);
  const published = JSON.parse(readFileSync(VECTORS, "utf8"));
  expect(published).toEqual(expected);
  for (const { address, frames } of published.addresses)
    expect(assembled(frames.map(hexToBytes))).toBe(address);
  for (const { frame, error } of published.rejectedFrames) {
    const bytes = hexToBytes(frame);
    if (error === "not a frame") expect(isFrame(bytes)).toBe(false);
    else expect(() => new FrameReader().read(bytes)).toThrow();
  }
  for (const { frames } of published.rejectedSets)
    expect(() => readAll(frames.map(hexToBytes))).toThrow(
      "did not fit together",
    );
});
