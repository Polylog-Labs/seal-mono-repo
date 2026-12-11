import { argon2id as wasmArgon2id } from "./vendor/hash-wasm-argon2";
import { argon2idAsync } from "@noble/hashes/argon2.js";

export interface Argon2Cost {
  memoryKiB: number;
  passes: number;
}

/**
 * The bytes a password stands for. Part of the account file format: the same
 * typed passphrase must open a file on any keyboard, OS or browser, so
 * composed and decomposed accents agree (NFC) and stray or doubled spaces
 * don't lock anyone out.
 */
export function normalizePassword(password: string) {
  return password.normalize("NFC").trim().replace(/\s+/gu, " ");
}

/**
 * Argon2id (RFC 9106, v0x13), parallelism 1, 32-byte output. The vendored
 * WebAssembly build (hash-wasm) is over ten times faster than this pure-JS
 * fallback; noble computes the same bytes where WebAssembly is switched off,
 * as in Tor Browser's "Safer" level, so a file still opens there, only slower.
 */
export async function argon2idBytes(
  password: Uint8Array,
  salt: Uint8Array,
  cost: Argon2Cost,
): Promise<Uint8Array> {
  try {
    return await wasmArgon2id({
      password,
      salt,
      parallelism: 1,
      iterations: cost.passes,
      memorySize: cost.memoryKiB,
      hashLength: 32,
      outputType: "binary",
    });
  } catch {
    return argon2idAsync(password, salt, {
      t: cost.passes,
      m: cost.memoryKiB,
      p: 1,
      dkLen: 32,
    });
  }
}

/** The wrapping key: usable for AES-GCM only, never readable back. */
export async function importWrappingKey(bytes: Uint8Array) {
  try {
    return await crypto.subtle.importKey(
      "raw",
      new Uint8Array(bytes),
      "AES-GCM",
      false,
      ["encrypt", "decrypt"],
    );
  } finally {
    bytes.fill(0);
  }
}
