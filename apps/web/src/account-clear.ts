import { accountStorageKeys, deleteAccountStorage } from "./account-storage";
import type { RemovalVerification } from "./account-removal";
import { forgetBackupFolder } from "./account-folder-backup";
import { forgetDeviceUnlocks } from "./device-unlock";

/** Every name SEAL gives a Web Storage key or an IndexedDB database starts like this. */
const SEAL_NAME = /^seal[:.-]/;

/**
 * Settings a person chose for this browser, by key or key prefix. They name no account, and some
 * keep a privacy choice (on-chain prices, own RPC and relayers), so clearing the accounts keeps
 * them. Every other SEAL key goes, including ones a later release adds.
 */
export const DEVICE_PREFERENCES = [
  "seal:appearance",
  "seal:language",
  "seal:payment-sounds",
  "seal:swap-earn-yield",
  "seal:price-source:v1",
  "seal:binance-prices:v1",
  "seal:calculator-price:v1",
  "seal.intent-timeout-minutes",
  "seal:auto-lock-minutes",
  "seal:selected-deployment",
  "seal:rpc:v1:",
  "seal:relayer:v1:",
  "seal:relayers:v1:",
  "seal:relayer-history:v1:",
  "seal:gas-station:rpc:v1:",
  "seal:swap-makers:v1:",
] as const;
/**
 * Device-wide signals other tabs still need after a clear. `seal:locked-at:v1` is the lock time
 * Lock writes just before clearing: a tab that was frozen or missed the BroadcastChannel message
 * reads it when it wakes and voids its unlock (account-session.ts), so it can't save the account
 * back. It is a bare timestamp and names no account.
 */
export const KEPT_SIGNALS = ["seal:locked-at:v1"] as const;
const preference = (key: string) =>
  (KEPT_SIGNALS as readonly string[]).includes(key) ||
  DEVICE_PREFERENCES.some((kept) =>
    kept.endsWith(":") ? key.startsWith(kept) : key === kept,
  );

/**
 * Every IndexedDB database the app opens. Clearing lists the browser's own SEAL databases where it
 * can (`indexedDB.databases()`); this list covers browsers that can't.
 */
export const KNOWN_DATABASES = [
  "seal-accounts",
  "seal-account-unlock-v2",
  "seal-account-device-unlocks-v1",
  "seal-account-backup-v1",
  "seal-pool-history",
  "seal-hash-pool-history",
] as const;

function clearStorage(storage: Storage) {
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key && SEAL_NAME.test(key) && !preference(key)) keys.push(key);
  }
  for (const key of keys) storage.removeItem(key);
}

async function sealDatabases(): Promise<string[]> {
  const names = new Set<string>(KNOWN_DATABASES);
  try {
    for (const { name } of (await indexedDB.databases?.()) ?? [])
      if (name && SEAL_NAME.test(name)) names.add(name);
  } catch {
    /* The known names still go. */
  }
  return [...names];
}

function deleteDatabase(name: string) {
  return new Promise<void>((resolve) => {
    const request = indexedDB.deleteDatabase(name);
    // Open connections close on the version change; a blocked delete finishes
    // as soon as they do, at the latest when the page reloads.
    request.onsuccess = request.onerror = request.onblocked = () => resolve();
  });
}

/** True while any tab holds the account open, on any network. */
export async function accountOpenSomewhere(id: string) {
  if (!navigator.locks?.query) return false;
  const { held = [], pending = [] } = await navigator.locks.query();
  const suffix = `:${id.toLowerCase()}`;
  return [...held, ...pending].some((lock) =>
    lock.name?.toLowerCase().endsWith(suffix),
  );
}

/**
 * Removes one account from this browser: its access record, its encrypted copy on every network,
 * its profile, its device unlock, and every SEAL key named for it (each per-account key carries
 * the account's id for this). Other accounts, and preferences, stay.
 * Funds are not touched, and backup copies on relayers or in a folder stay where they are: the
 * account's 24 recovery words bring it back on any device. The account must be locked everywhere
 * first; an account open in another tab is refused.
 */
export async function removeAccountFromDevice(
  id: string,
  verification: RemovalVerification,
) {
  if (!/^0x[\da-f]{40}$/i.test(id)) throw new Error("Choose an account.");
  if (await accountOpenSomewhere(id))
    throw new Error(
      "This account is open in another tab. Lock it there, then remove it here.",
    );
  const lower = id.toLowerCase();
  const names = (key: string) => key.toLowerCase().includes(lower);
  const { credentials, pins } = await verification.consume(id);
  // Remove only the verified account. An earlier build named copies by eight
  // digits; keep ambiguous legacy copies while another account shares them.
  if (import.meta.env.VITE_SHELL === "app") {
    const prefix = "seal:account-access:" + lower.slice(0, 10);
    const sharedPrefix = accountStorageKeys().some(
      (key) => key.toLowerCase().startsWith(prefix) && !names(key),
    );
    const native = await import("./platform/native");
    await native.forgetAccountCopies(id, !sharedPrefix);
    for (const credential of credentials)
      await native.biometricForget(credential);
    for (const pin of pins) await native.pinForget(pin);
  }
  await deleteAccountStorage(names);
  if (import.meta.env.VITE_SHELL !== "app" && credentials.length) {
    // WebAuthn only offers an advisory signal to the platform.
    const { forgetPasskeyCredential } = await import("./passkey-unlock");
    for (const credential of credentials)
      await forgetPasskeyCredential(credential);
  }
  await forgetDeviceUnlocks(names).catch(() => {});
  for (const storage of webStorages()) {
    const keys: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (!key || !SEAL_NAME.test(key)) continue;
      if (names(key) || (key.startsWith(ACTIVE) && opened(storage, key, lower)))
        keys.push(key);
    }
    for (const key of keys) storage.removeItem(key);
  }
  if (import.meta.env.VITE_SHELL !== "app")
    await forgetBackupFolder(id).catch(() => {});
}

const ACTIVE = "seal:active-account:";
/** The network's last-opened pointer names this account. */
function opened(storage: Storage, key: string, id: string) {
  try {
    const saved = JSON.parse(storage.getItem(key) ?? "null");
    return (
      typeof saved?.address === "string" && saved.address.toLowerCase() === id
    );
  } catch {
    return false;
  }
}
function webStorages(): Storage[] {
  const found: Storage[] = [];
  for (const read of [() => localStorage, () => sessionStorage])
    try {
      found.push(read());
    } catch {
      /* Disabled Web Storage holds nothing. */
    }
  return found;
}

/**
 * Keys earlier releases wrote that no account can be removed by: plaintext withdrawal addresses
 * shared by every account on the device, and delivery cursors named by a key fingerprint instead
 * of the account. Deleted when the app starts.
 */
const RETIRED = ["seal:withdraw-destinations:", "seal:transfer-delivery:v2:"];
export function forgetRetiredKeys() {
  for (const storage of webStorages()) {
    const keys: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key && RETIRED.some((prefix) => key.startsWith(prefix)))
        keys.push(key);
    }
    for (const key of keys) storage.removeItem(key);
  }
}

/**
 * Removes every SEAL account from this browser: every SEAL key in localStorage and sessionStorage
 * (account vaults' markers, unlock sessions, backup records, delivery cursors, claim and payment
 * links, the remembered wallet, caches) and every SEAL IndexedDB database. Only the settings in
 * `DEVICE_PREFERENCES` and `KEPT_SIGNALS` stay. Every tab and the unlock worker drop the unlock
 * first (Lock), and the unlock worker is unregistered. Funds are not touched onchain, and copies
 * already on relayers or in a folder stay where they are; without one of them (or a file) and the
 * password nothing can open the account again.
 */
export async function clearAccountData(verification: RemovalVerification) {
  const { credentials, pins } = await verification.consume("all");
  if (import.meta.env.VITE_SHELL === "app") {
    const native = await import("./platform/native");
    await native.forgetAccountCopies();
    for (const credential of credentials)
      await native.biometricForget(credential);
    for (const pin of pins) await native.pinForget(pin);
  }
  // Loaded on demand: main.tsx imports this file for forgetRetiredKeys, and a static import would
  // pull the account code into the entry chunk (see stale-release.ts).
  await (await import("./account-session")).clearUnlockSession();
  for (const storage of webStorages()) clearStorage(storage);
  await Promise.all((await sealDatabases()).map(deleteDatabase));
}
