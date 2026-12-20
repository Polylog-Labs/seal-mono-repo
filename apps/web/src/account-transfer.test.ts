import { describe, expect, it } from "vitest";
import QRCode from "qrcode";
import jsQR from "jsqr";
import {
  MAX_PACKAGE_BYTES,
  TransferReceiver,
  TransferTooLargeError,
  checkCode,
  readOffer,
  sealTransfer,
} from "./account-transfer";
import { FRAME_ERROR_CORRECTION, FrameReader, splitFrames } from "./address-qr";
import { phraseFromEntropy } from "./account-root";
import type { Json } from "./account-codec";

const ROOT = Uint8Array.from({ length: 32 }, (_, i) => i * 7 + 1);
const DOCUMENT = {
  stack: "hash-based",
  exportedAt: 1,
  name: "Savings",
  pools: [
    {
      chainId: "11155111",
      pool: "0x00000000000000000000000000000000000000c0",
      state: { notes: [], memosScanned: "0" },
      app: { contacts: [{ name: "Ada", address: "0x01" }] },
    },
  ],
} as unknown as Json;

/** Each frame drawn as a QR code's pixels and read back by the app's decoder, in shuffled order. */
function throughCamera(payload: Uint8Array): Uint8Array {
  const frames = splitFrames(payload);
  const order = frames.map((_, i) => i).reverse();
  const reader = new FrameReader();
  for (const at of [...order, ...order]) {
    const code = QRCode.create([{ data: frames[at], mode: "byte" }], {
      errorCorrectionLevel: FRAME_ERROR_CORRECTION,
    });
    const size = code.modules.size;
    const scale = 4;
    const side = (size + 8) * scale;
    const pixels = new Uint8ClampedArray(side * side * 4).fill(255);
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++)
        if (code.modules.get(y, x))
          for (let dy = 0; dy < scale; dy++)
            for (let dx = 0; dx < scale; dx++) {
              const p =
                (((y + 4) * scale + dy) * side + (x + 4) * scale + dx) * 4;
              pixels[p] = pixels[p + 1] = pixels[p + 2] = 0;
            }
    const read = jsQR(pixels, side, side);
    if (!read) throw new Error("unreadable frame");
    const result = reader.read(Uint8Array.from(read.binaryData));
    if ("payload" in result) return result.payload;
  }
  throw new Error("frames never completed");
}

describe("moving an account by QR codes", () => {
  it("carries the words and the document to the screen that offered, through the codes", async () => {
    const receiver = new TransferReceiver();
    const offer = readOffer(throughCamera(receiver.offer));
    expect(offer.check).toBe(receiver.check);
    expect(offer.check).toMatch(/^\d{4}( \d{4}){4}$/);
    expect(splitFrames(receiver.offer)).toHaveLength(5);

    const payload = await sealTransfer(offer.publicKey, ROOT, DOCUMENT);
    const received = await receiver.open(throughCamera(payload));
    expect(received.phrase).toBe(phraseFromEntropy(ROOT));
    expect(received.document).toEqual(DOCUMENT);
    receiver.close();
  });

  it("opens only for the screen it was made for, and only unchanged", async () => {
    const receiver = new TransferReceiver();
    const other = new TransferReceiver();
    expect(other.check).not.toBe(receiver.check);
    const payload = await sealTransfer(receiver.publicKey, ROOT, DOCUMENT);
    await expect(other.open(payload)).rejects.toThrow("another screen");
    const changed = payload.slice();
    changed[changed.length - 1] ^= 1;
    await expect(receiver.open(changed)).rejects.toThrow("another screen");
    receiver.close();
    await expect(receiver.open(payload)).rejects.toThrow("closed");
  });

  it("refuses codes of another kind", async () => {
    const receiver = new TransferReceiver();
    expect(() => readOffer(new Uint8Array(1226))).toThrow("receive an account");
    const offer = receiver.offer;
    const bad = offer.slice();
    bad.fill(0xff, 4 + 1184);
    expect(() => readOffer(bad)).toThrow("receive an account");
    // An earlier version's offer, which had a six-digit check code.
    const earlier = offer.slice();
    earlier[3] = "1".charCodeAt(0);
    expect(() => readOffer(earlier)).toThrow("receive an account");
    await expect(receiver.open(offer)).rejects.toThrow("aren’t an account");
  });

  it("fits a package in 255 codes, or says to use the account file", async () => {
    const receiver = new TransferReceiver();
    // Random text does not compress.
    const noise = Array.from({ length: 2 }, () =>
      Array.from(crypto.getRandomValues(new Uint8Array(65_536)), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join(""),
    ).join("");
    await expect(
      sealTransfer(receiver.publicKey, ROOT, { noise } as unknown as Json),
    ).rejects.toBeInstanceOf(TransferTooLargeError);
    // An ordinary account's records compress well below that.
    const big = {
      ...(DOCUMENT as object),
      activity: Array.from({ length: 2_000 }, (_, i) => ({
        id: `activity-${i}`,
        kind: "payment",
        amount: String(1_000_000 + i),
        at: 1_700_000_000_000 + i,
      })),
    } as unknown as Json;
    const payload = await sealTransfer(receiver.publicKey, ROOT, big);
    expect(payload.length).toBeLessThan(MAX_PACKAGE_BYTES);
    expect((await receiver.open(payload)).document).toEqual(big);
  });

  it("gives a key's check code from its bytes alone", () => {
    const key = new Uint8Array(1216).fill(3);
    expect(checkCode(key)).toBe(checkCode(key.slice()));
    // SHA-256("seal.transfer.check" ‖ key) mod 10^20, computed outside this code.
    expect(checkCode(key.fill(7))).toBe("9127 5790 5616 1105 5288");
  });
});
