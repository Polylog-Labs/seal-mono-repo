import { afterEach, expect, it, vi } from "vitest";
import { argon2id as nobleArgon2id } from "@noble/hashes/argon2.js";
import { argon2id as wasmArgon2id } from "./vendor/hash-wasm-argon2";
import { argon2idBytes, normalizePassword } from "./account-argon2";

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
afterEach(() => vi.unstubAllGlobals());

it("matches the RFC 9106 Argon2id test vector (pure-JS path)", () => {
  // RFC 9106 §5.3: P = 32×0x01, S = 16×0x02, K = 8×0x03, X = 12×0x04.
  const tag = nobleArgon2id(
    new Uint8Array(32).fill(1),
    new Uint8Array(16).fill(2),
    {
      t: 3,
      m: 32,
      p: 4,
      key: new Uint8Array(8).fill(3),
      personalization: new Uint8Array(12).fill(4),
      dkLen: 32,
    },
  );
  expect(hex(tag)).toBe(
    "0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659",
  );
});

it("the vendored WebAssembly build and the pure-JS fallback derive identical keys", async () => {
  for (const [password, cost] of [
    ["correct horse battery staple", { memoryKiB: 19_456, passes: 1 }],
    ["café über 中文 passphrase", { memoryKiB: 19_456, passes: 2 }],
  ] as const) {
    const bytes = new TextEncoder().encode(password);
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const wasm = await wasmArgon2id({
      password: bytes,
      salt,
      parallelism: 1,
      iterations: cost.passes,
      memorySize: cost.memoryKiB,
      hashLength: 32,
      outputType: "binary",
    });
    const js = nobleArgon2id(bytes, salt, {
      t: cost.passes,
      m: cost.memoryKiB,
      p: 1,
      dkLen: 32,
    });
    expect(hex(wasm)).toBe(hex(js));
  }
});

it("falls back to pure JS with the same output where WebAssembly is switched off", async () => {
  const password = new TextEncoder().encode("same bytes either way");
  const salt = new Uint8Array(16).fill(9);
  const cost = { memoryKiB: 19_456, passes: 1 };
  const fast = await argon2idBytes(password, salt, cost);
  vi.stubGlobal("WebAssembly", undefined);
  const slow = await argon2idBytes(password, salt, cost);
  expect(hex(slow)).toBe(hex(fast));
});

it("normalizes Unicode form and whitespace, nothing else", () => {
  expect(normalizePassword("  two  words\n")).toBe("two words");
  expect(normalizePassword("café")).toBe("café");
  expect(normalizePassword("Case Stays")).toBe("Case Stays");
});
