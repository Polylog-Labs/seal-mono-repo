import { en } from "../../shared/i18n/core";
import { decodeBase64, validateKdf, type AccountKdf } from "./account-file";
import {
  argon2idBytes,
  importWrappingKey,
  normalizePassword,
} from "./account-argon2";

/** Generous: without WebAssembly or a JIT, 64 MiB × 3 passes can take a minute. */
const DERIVATION_TIMEOUT_MS = 300_000;

/**
 * Derives the AES-GCM key that wraps an account's vault key. Runs in a worker
 * so typing and animations stay smooth for the second or so this takes.
 * Nothing leaves the browser; the key comes back non-extractable.
 */
export async function deriveWrappingKey(
  password: string,
  kdf: AccountKdf,
): Promise<CryptoKey> {
  const { memoryKiB, passes, salt } = validateKdf(kdf);
  const encoded = () => new TextEncoder().encode(normalizePassword(password));
  const saltBytes = decodeBase64(salt, 16, 64);
  const inPage = async () => {
    const bytes = encoded();
    try {
      return await importWrappingKey(
        await argon2idBytes(bytes, saltBytes, { memoryKiB, passes }),
      );
    } finally {
      bytes.fill(0);
    }
  };
  // Unit tests run without workers or a DOM.
  if (typeof Worker === "undefined") return inPage();
  try {
    return await inWorker(encoded(), saltBytes.slice(), memoryKiB, passes);
  } catch (error) {
    if (!(error instanceof WorkerUnavailable)) throw error;
    // The worker couldn't start, or couldn't hand its key back (WebKit can refuse to pass a
    // CryptoKey between threads). The same derivation on the page gives the same key; it only
    // holds the page for a second.
    return inPage();
  }
}

class WorkerUnavailable extends Error {}

function inWorker(
  encoded: Uint8Array,
  salt: Uint8Array,
  memoryKiB: number,
  passes: number,
) {
  // Sized exactly: the worker hashes the whole buffer it receives.
  const bytes =
    encoded.byteOffset === 0 && encoded.byteLength === encoded.buffer.byteLength
      ? encoded
      : encoded.slice();
  let worker: Worker;
  try {
    worker = new Worker(new URL("./account-kdf.worker.ts", import.meta.url), {
      type: "module",
    });
  } catch {
    encoded.fill(0);
    bytes.fill(0);
    return Promise.reject(new WorkerUnavailable());
  }
  return new Promise<CryptoKey>((resolve, reject) => {
    const timer = setTimeout(
      () =>
        reject(
          new Error(
            "Checking the password took too long on this device. Try again.",
          ),
        ),
      DERIVATION_TIMEOUT_MS,
    );
    worker.onmessage = ({ data }) => {
      clearTimeout(timer);
      if (data?.key instanceof CryptoKey) resolve(data.key);
      else if (data?.unsendable) reject(new WorkerUnavailable());
      else
        reject(
          new Error(
            typeof data?.error === "string"
              ? data.error
              : en("The password could not be processed on this device."),
          ),
        );
    };
    worker.onmessageerror = () => {
      clearTimeout(timer);
      reject(new WorkerUnavailable());
    };
    worker.onerror = (event) => {
      event.preventDefault();
      clearTimeout(timer);
      reject(new WorkerUnavailable());
    };
    // Transferred, so the page keeps no copy of the encoded password.
    worker.postMessage(
      { password: bytes.buffer, salt: salt.buffer, memoryKiB, passes },
      [bytes.buffer, salt.buffer],
    );
  }).finally(() => {
    worker.terminate();
    if (bytes.byteLength) bytes.fill(0);
    if (encoded.byteLength) encoded.fill(0);
  });
}
