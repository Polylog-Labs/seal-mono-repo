import { en } from "../../shared/i18n/core";
import { argon2idBytes, importWrappingKey } from "./account-argon2";

/**
 * One derivation per worker: the page terminates it afterwards, which frees
 * Argon2's memory and the password bytes. Only the non-extractable key leaves.
 */
self.onmessage = async ({
  data,
}: MessageEvent<{
  password: ArrayBuffer;
  salt: ArrayBuffer;
  memoryKiB: number;
  passes: number;
}>) => {
  const password = new Uint8Array(data.password);
  try {
    let key: CryptoKey;
    try {
      key = await importWrappingKey(
        await argon2idBytes(password, new Uint8Array(data.salt), data),
      );
    } catch (error) {
      self.postMessage({
        error:
          error instanceof Error
            ? error.message
            : en("The password could not be processed on this device."),
      });
      return;
    }
    try {
      self.postMessage({ key });
    } catch {
      // This browser can't pass a CryptoKey between threads: the page derives it itself.
      self.postMessage({ unsendable: true });
    }
  } finally {
    password.fill(0);
  }
};
