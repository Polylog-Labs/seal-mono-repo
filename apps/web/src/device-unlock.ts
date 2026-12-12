import { en } from "../../shared/i18n/core";
import { readAccountStorage, accountStorageKeys } from "./account-storage";
import type { Config, Session } from "./types";

const DATABASE = "seal-account-device-unlocks-v1";
const STORE = "keys";
const identityGate = (account: string) =>
  `seal:account-device-identity:v1:${account.slice(-42).toLowerCase()}`;
export const deviceGeneration = (account: string) =>
  localStorage.getItem(identityGate(account));
const permitKey = (account: string) => `seal:device-unlock:${account}`;

export function accountStorageKey(config: Config, address: string) {
  return `seal:account:v1:${config.chainId}:${config.deploymentId}:${address.toLowerCase()}`;
}

async function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let blocked = false;
    const timer = setTimeout(() => {
      blocked = true;
      reject(new Error("Device storage did not respond. Retry saved access."));
    }, 5000);
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => {
      clearTimeout(timer);
      if (blocked) return request.result.close();
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => {
      clearTimeout(timer);
      reject(request.error);
    };
    request.onblocked = () => {
      blocked = true;
      clearTimeout(timer);
      reject(new Error("Device storage is busy."));
    };
  });
}

async function access<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await database();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(STORE, mode);
      const request = run(transaction.objectStore(STORE));
      const timer = setTimeout(() => {
        try {
          transaction.abort();
        } catch {
          /* Already completed. */
        }
        reject(
          new Error("Device storage did not respond. Retry saving access."),
        );
      }, 5000);
      const finish = (callback: () => void) => {
        clearTimeout(timer);
        callback();
      };
      transaction.oncomplete = () => finish(() => resolve(request.result));
      transaction.onabort = () =>
        finish(() =>
          reject(
            transaction.error ||
              new Error("Device storage write was interrupted."),
          ),
        );
      transaction.onerror = () =>
        finish(() =>
          reject(transaction.error || new Error("Device storage failed.")),
        );
    });
  } finally {
    db.close();
  }
}

/** Deletes the device-held keys whose names `match` accepts, such as a removed account's. */
export async function forgetDeviceUnlocks(match: (key: string) => boolean) {
  const keys = await access("readonly", (store) => store.getAllKeys());
  for (const key of keys)
    if (typeof key === "string" && match(key))
      await access("readwrite", (store) => store.delete(key));
}

export function isDeviceRemembered(account: string) {
  const permit = localStorage.getItem(permitKey(account));
  return Boolean(permit && !permit.startsWith("revoked:"));
}

export async function rememberDevice(session: Session): Promise<boolean> {
  if (session.locked) throw new Error("Unlock the account first.");
  // Device-held keys are for local test personas only; private accounts
  // always need their device password.
  if (session.vault.access)
    throw new Error("Private accounts open only with their device password.");
  const key = session.encryptionKey;
  if (key.extractable || key.algorithm.name !== "AES-GCM")
    throw new Error("This key cannot be remembered safely.");
  // Store the non-extractable CryptoKey by structured clone. Never export the
  // key, store a signature, or copy private account data into the connection link.
  const permit = crypto.randomUUID();
  const gate = permitKey(session.storageKey);
  const generation = localStorage.getItem(gate);
  const { decryptVault } = await import("./storage");
  const saved = await readAccountStorage(session.storageKey);
  if (!saved)
    throw new Error("Save the encrypted account before saving device access.");
  const vault = await decryptVault(saved, key);
  if (vault.keys.spendKeyHash !== session.vault.keys.spendKeyHash)
    throw new Error("The device key does not match this account.");
  try {
    if (
      session.locked ||
      localStorage.getItem(gate) !== generation ||
      deviceGeneration(session.storageKey) !== session.deviceGeneration
    )
      return false;
    await access("readwrite", (store) =>
      store.put(
        {
          version: 1,
          generation: session.deviceGeneration,
          key,
          permit,
          identity: vault.keys.spendKeyHash.toString(),
          address: session.address,
        },
        `${session.storageKey}:${permit}`,
      ),
    );
    if (
      session.locked ||
      localStorage.getItem(gate) !== generation ||
      deviceGeneration(session.storageKey) !== session.deviceGeneration
    )
      return false;
    const record = await access("readonly", (store) =>
      store.get(`${session.storageKey}:${permit}`),
    );
    const verified = await decryptVault(saved, record.key);
    if (
      verified.keys.spendKeyHash !== session.vault.keys.spendKeyHash ||
      record.permit !== permit
    )
      throw new Error("Device access verification failed.");
    if (
      session.locked ||
      localStorage.getItem(gate) !== generation ||
      deviceGeneration(session.storageKey) !== session.deviceGeneration
    )
      return false;
    localStorage.setItem(gate, permit);
    return true;
  } catch (error) {
    // Preserve the previous gate and account; persistence failure is not logout.
    throw error;
  }
}

export class SavedDeviceAccessError extends Error {
  constructor(cause: unknown) {
    super(
      en(
        "Device storage could not be opened. Retry saved access or restore your account backup.",
      ),
      { cause },
    );
    this.name = "SavedDeviceAccessError";
  }
}

export async function readRememberedKey(
  account: string,
): Promise<CryptoKey | null> {
  const gate = permitKey(account);
  const permit = localStorage.getItem(gate);
  if (!permit || permit.startsWith("revoked:")) return null;
  try {
    const record = await access("readonly", (store) =>
      store.get(`${account}:${permit}`),
    );
    const key = record?.key;
    if (
      localStorage.getItem(gate) !== permit ||
      record?.version !== 1 ||
      record?.permit !== permit ||
      (record.generation ?? null) !== deviceGeneration(account) ||
      !(key instanceof CryptoKey) ||
      key.extractable ||
      key.type !== "secret" ||
      key.algorithm.name !== "AES-GCM" ||
      !key.usages.includes("decrypt") ||
      !key.usages.includes("encrypt")
    )
      throw new Error(
        "Saved device access is incomplete. Recover access explicitly; the account has been preserved.",
      );
    return key;
  } catch (error) {
    throw new SavedDeviceAccessError(error);
  }
}

/** Public vault identifiers only. Keys and account contents remain encrypted/local. */
export function savedIdentityAccounts(account: string) {
  const suffix = account.slice(-42).toLowerCase();
  const sources: string[] = [];
  for (const key of accountStorageKeys()) {
    if (
      key !== account &&
      /^seal:account:v1:/.test(key) &&
      key.toLowerCase().endsWith(suffix) &&
      isDeviceRemembered(key)
    )
      sources.push(key);
  }
  return sources.sort();
}

export function watchDeviceAccess(account: string, revoked: () => void) {
  const changed = (event: StorageEvent) => {
    if (
      event.key === null ||
      event.key === identityGate(account) ||
      (event.key === permitKey(account) && !isDeviceRemembered(account))
    )
      revoked();
  };
  window.addEventListener("storage", changed);
  return () => window.removeEventListener("storage", changed);
}
