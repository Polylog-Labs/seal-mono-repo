import { randomBytes } from "@noble/hashes/utils.js";
import { Mnemonic, getBytes } from "ethers";

export const ROOT_WORDS = 24;
export const ROOT_ENTROPY_BYTES = 32;
export class RootPhraseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RootPhraseError";
  }
}

/** A new 24-word phrase from 32 random bytes. */
export function createRootPhrase(
  random: (length: number) => Uint8Array = randomBytes,
): string {
  const entropy = random(ROOT_ENTROPY_BYTES);
  if (!(entropy instanceof Uint8Array) || entropy.length !== ROOT_ENTROPY_BYTES)
    throw new Error("random source must return exactly 32 bytes");
  try {
    return Mnemonic.fromEntropy(entropy).phrase;
  } finally {
    entropy.fill(0);
  }
}

/**
 * The canonical spelling of a phrase: lowercase words separated by one space. Accepts any
 * whitespace, line breaks and numbering such as "1. abandon 2. ability" from a printed sheet.
 * Rejects anything that is not exactly 24 English BIP39 words with a valid checksum.
 */
export function normalizeRootPhrase(text: string): string {
  if (typeof text !== "string" || text.length > 4096)
    throw new RootPhraseError("Enter your 24 recovery words.");
  const words = text
    .normalize("NFKD")
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter(Boolean);
  if (words.length !== ROOT_WORDS)
    throw new RootPhraseError(
      `A recovery phrase has 24 words. This one has ${words.length}.`,
    );
  const phrase = words.join(" ");
  if (!Mnemonic.isValidMnemonic(phrase))
    throw new RootPhraseError(
      "These words aren’t a valid recovery phrase. Check each word and its order.",
    );
  return phrase;
}

/** The 64-byte BIP39 seed (PBKDF2-HMAC-SHA512, 2048 rounds, salt "mnemonic", no passphrase). */
export function rootSeed(phrase: string): Uint8Array {
  return getBytes(Mnemonic.fromPhrase(normalizeRootPhrase(phrase)).computeSeed());
}
