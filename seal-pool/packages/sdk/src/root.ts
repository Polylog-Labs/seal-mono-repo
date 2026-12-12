/**
 * The account root: one 24-word BIP39 phrase (256 bits of entropy). Every key and note secret of a
 * SEAL account derives from it with HKDF-SHA256 under frozen labels (docs/protocol/KEYS.md). The
 * labels never change: a changed label is a different account.
 */
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { utf8ToBytes } from "@noble/hashes/utils.js";

export { ROOT_WORDS, ROOT_ENTROPY_BYTES, RootPhraseError, createRootPhrase, normalizeRootPhrase, rootSeed } from "./mnemonic.js";

/** HKDF salt of every account key derived from the BIP39 seed. */
export const ROOT_SALT = "seal.root";

/** `K(label) = HKDF-SHA256(ikm = seed, salt = "seal.root", info = label)`. */
export function rootKey(seed: Uint8Array, label: string, length = 32) {
  if (!(seed instanceof Uint8Array) || seed.length !== 64)
    throw new RangeError("A BIP39 seed is 64 bytes");
  return hkdf(sha256, seed, utf8ToBytes(ROOT_SALT), utf8ToBytes(label), length);
}

/** Frozen account-key labels. */
export const ROOT_LABELS = Object.freeze({
  spend: "seal.root|spend",
  viewing: "seal.root|xwing",
  recovery: "seal.root|recovery",
  indexing: "seal.root|indexing",
  address: "seal.root|address",
  vault: "seal.root|vault",
  backup: "seal.root|backup",
  margin: "seal.root|margin",
  link: "seal.root|link",
  statement: "seal.root|statement",
});
