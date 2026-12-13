import { hkdfSync, pbkdf2Sync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ROOT_LABELS,
  createRootPhrase,
  normalizeRootPhrase,
  rootKey,
  rootSeed,
} from "../src/root.js";

describe("account recovery from printed words", () => {
  it("uses 32 bytes exactly and clears the supplied entropy", () => {
    const bytes = new Uint8Array(32).fill(7);
    const words = createRootPhrase((length) => {
      expect(length).toBe(32);
      return bytes;
    });
    expect(words.split(" ")).toHaveLength(24);
    expect(bytes).toEqual(new Uint8Array(32));
    for (const length of [31, 33]) {
      expect(() => createRootPhrase(() => new Uint8Array(length))).toThrow(
        /exactly 32 bytes/,
      );
    }
  });

  it("derives the same keys after transcription and agrees with Node's KDFs", () => {
    const words = createRootPhrase((length) =>
      Uint8Array.from({ length }, (_, i) => i),
    );
    const printed = words
      .split(" ")
      .map((word, i) => `${i + 1}. ${word.toUpperCase()}`)
      .join("\n");
    const seed = rootSeed(printed);
    const expected = pbkdf2Sync(words, "mnemonic", 2048, 64, "sha512");
    expect(seed).toEqual(new Uint8Array(expected));
    for (const [use, label] of Object.entries(ROOT_LABELS)) {
      // The viewing key retains its original algorithm name in the frozen label.
      const name = use === "viewing" ? "xwing" : use;
      const key = hkdfSync(
        "sha256",
        expected,
        "seal.root",
        "seal.root|" + name,
        32,
      );
      expect(rootKey(seed, label)).toEqual(new Uint8Array(key));
    }
    expect(() => rootKey(seed.slice(1), ROOT_LABELS.spend)).toThrow(/64 bytes/);
    expect(() => normalizeRootPhrase(" ".repeat(4097))).toThrow(
      /24 recovery words/,
    );
  });
});
