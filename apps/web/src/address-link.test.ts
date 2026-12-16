import { expect, it } from "vitest";
import QRCode from "qrcode";
import jsQR from "jsqr";
import { xwingPublicKey } from "@seal-pool/sdk";
import { addressLink, readAddressLink, scanAddress } from "./address-link";
import { paymentAddress } from "./files";

const keys = {
  spendKeyHash: 123n,
  viewingPublicKey: xwingPublicKey(new Uint8Array(32).fill(7), "viewing"),
};
const address = paymentAddress(keys);
it("puts the recipient in a fragment and names no network", () => {
  const url = new URL(
    addressLink(address, "https://app.seal.test/settings?old=value#old"),
  );
  expect(url.origin + url.pathname).toBe("https://app.seal.test/");
  expect(url.search).toBe("");
  expect(readAddressLink(url.hash)).toBe(address);
  expect(scanAddress(url.href)).toBe(address);
  expect(scanAddress(` ${address} `)).toBe(address);
  expect(readAddressLink("#settings")).toBeNull();
});
it("rejects malformed content without navigating, and opens on any network", () => {
  for (const value of [
    "0x123",
    "javascript:alert(1)",
    "https://example.com/",
    "seal_broken",
    "a".repeat(5000),
  ])
    expect(() => scanAddress(value)).toThrow();
  expect(() => readAddressLink("#send=%ZZ")).toThrow(/invalid/);
  // A link made on another network still opens: the address has no network.
  const link = addressLink(address, "https://seal.test");
  expect(scanAddress(link)).toBe(address);
  expect(
    scanAddress(`https://seal.test/app?deployment=another#send=${address}`),
  ).toBe(address);
});
it("reads address links at the root and at /app, which older links name", () => {
  const hash = `#send=${encodeURIComponent(address)}`;
  for (const path of ["", "/", "/app", "/?deployment=x", "/app?deployment=x"])
    expect(scanAddress(`https://app.seal.test${path}${hash}`)).toBe(address);
  for (const path of ["/app/", "/apps", "/settings", "/sandbox", "/app/send"])
    expect(() => scanAddress(`https://app.seal.test${path}${hash}`)).toThrow(
      "Scan a SEAL address QR code.",
    );
});
it("uses the exact same address in the link and when pasted", () => {
  const link = addressLink(address, "https://app.seal.test");
  expect(link).toBe(`https://app.seal.test/#send=${address}`);
  expect(scanAddress(link)).toBe(address);
  expect(scanAddress(address)).toBe(address);
  expect(() => readAddressLink(`#send=SEAL.${address.slice(5)}`)).toThrow();
});
it("rejects a damaged address in deep links, QR scans, pastes and generated links", () => {
  const damaged = `${address.slice(0, -1)}g`;
  const hash = `#send=${damaged}`;
  expect(() => readAddressLink(hash)).toThrow();
  expect(() => scanAddress(`https://app.seal.test/${hash}`)).toThrow();
  expect(() => scanAddress(damaged)).toThrow();
  expect(() => addressLink(damaged, "https://app.seal.test")).toThrow();
});
it("opens an address copied from the installed app on the recipient's device", () => {
  const link = addressLink(address, "tauri://localhost/");
  expect(link).toBe(`https://app.sealpool.app/#send=${address}`);
  expect(scanAddress(link)).toBe(address);
});
// The app shows its own codes (address-qr.ts); a code made elsewhere from the copied link reads too.
it("reads a QR code of the address's link through the camera decoder", () => {
  const link = addressLink(address, "https://app.sealpool.app");
  const { modules } = QRCode.create(link, { errorCorrectionLevel: "L" });

  const scale = 4,
    quiet = 4,
    size = (modules.size + quiet * 2) * scale;
  const pixels = new Uint8ClampedArray(size * size * 4).fill(255);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const row = Math.floor(y / scale) - quiet,
        col = Math.floor(x / scale) - quiet;
      if (
        row >= 0 &&
        col >= 0 &&
        row < modules.size &&
        col < modules.size &&
        modules.get(row, col)
      ) {
        const offset = (y * size + x) * 4;
        pixels[offset] = pixels[offset + 1] = pixels[offset + 2] = 0;
      }
    }
  expect(scanAddress(jsQR(pixels, size, size)!.data)).toBe(address);
});
