import { en } from "../../shared/i18n/core";
import { unwrapVaultKeyBytes, WrongPasswordError } from "./account-file";
import { deriveWrappingKey } from "./account-kdf";
import { initializeAccountStorage } from "./account-storage";
import { pinVaultKey } from "./pin-unlock";
import { passkeyVaultKey, type PasskeyUnlock } from "./passkey-unlock";
import { readAccessRecord, sameKdf, savedAccessIds } from "./private-account";

const changed = () =>
  new Error(en("Saved accounts changed. Cancel and try again."));

/**
 * One removal confirmation. Never reuse an unlocked session or a remembered device key.
 * Keep only the encrypted wraps that were checked, so a changed credential, or an account
 * added in another tab, can't be silently included in an earlier confirmation.
 */
export class RemovalVerification {
  private readonly verified = new Map<
    string,
    { method: "password" | "passkey" | "pin"; wrap: string }
  >();

  constructor(private readonly ids: readonly string[]) {}

  get next() {
    return this.ids.find((id) => !this.verified.has(id));
  }

  async verify(
    method: { password: string } | { passkey: PasskeyUnlock } | { pin: string },
  ) {
    const id = this.next;
    if (!id) throw changed();
    if ("pin" in method) {
      const saved = (await readAccessRecord(id))?.pin;
      if (!saved) throw changed();
      (await pinVaultKey(id, saved, method.pin)).fill(0);
      this.verified.set(id, { method: "pin", wrap: JSON.stringify(saved) });
      return;
    }
    if ("passkey" in method) {
      // Start the platform prompt directly from the tap. A passkey covers only its account.
      (await passkeyVaultKey(id, method.passkey)).fill(0);
      this.verified.set(id, {
        method: "passkey",
        wrap: JSON.stringify(method.passkey),
      });
      return;
    }

    if (!method.password) throw new WrongPasswordError();
    const account = await readAccessRecord(id);
    if (!account) throw changed();
    if (!account.password) throw new WrongPasswordError();
    const { kdf } = account.password;
    const key = await deriveWrappingKey(method.password, kdf);
    // Derive once for the shared device password, but check every wrap. Older accounts
    // with a password of their own get their own prompt. No account is opened or modified.
    for (const other of this.ids) {
      if (this.verified.has(other)) continue;
      const record = other === id ? account : await readAccessRecord(other);
      if (!record) throw changed();
      if (!record.password || !sameKdf(kdf, record.password.kdf)) continue;
      try {
        (await unwrapVaultKeyBytes(record.password, key)).fill(0);
      } catch (error) {
        if (other !== id && error instanceof WrongPasswordError) continue;
        throw error;
      }
      this.verified.set(other, {
        method: "password",
        wrap: JSON.stringify(record.password),
      });
    }
  }

  /** Check an account id or "all" before locking any open account. */
  async requireCurrent(target: string) {
    if (target === "all") await initializeAccountStorage();
    const ids = target === "all" ? savedAccessIds() : [target];
    if (!ids.length || this.next || ids.length !== this.verified.size)
      throw changed();
    const credentials: string[] = [];
    const pins: string[] = [];
    for (const id of ids) {
      const proof = this.verified.get(id);
      const record = await readAccessRecord(id);
      if (
        !proof ||
        !record ||
        JSON.stringify(record[proof.method]) !== proof.wrap
      )
        throw changed();
      if (record.passkey) credentials.push(record.passkey.credentialId);
      if (record.pin) pins.push(record.pin.credentialId);
    }
    return { credentials, pins };
  }

  /** The storage operation rechecks after the lock and uses up this confirmation. */
  async consume(target: string) {
    const credentials = await this.requireCurrent(target);
    if (!this.verified.size) throw changed();
    this.verified.clear();
    return credentials;
  }
}
