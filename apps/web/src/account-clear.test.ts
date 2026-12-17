import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  clearAccountData,
  DEVICE_PREFERENCES,
  forgetRetiredKeys,
  KNOWN_DATABASES,
  removeAccountFromDevice,
} from "./account-clear";
import { RemovalVerification } from "./account-removal";
import type { Config } from "./types";

function storage() {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    key: (i: number) => [...values.keys()][i] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
    clear: () => values.clear(),
  };
}
const keys = (s: Storage) => [...Array(s.length).keys()].map((i) => s.key(i)!);

beforeEach(() => {
  vi.stubGlobal("localStorage", storage());
  vi.stubGlobal("sessionStorage", storage());
  vi.stubGlobal("navigator", {
    locks: { query: async () => ({ held: [], pending: [] }) },
  });
});
afterEach(() => vi.unstubAllGlobals());

const A = "0x1111111111111111111111111111111111111111";
const B = "0x2222222222222222222222222222222222222222";
const config = {
  version: 1,
  chainId: 11155111,
  deploymentId: "clear-test",
  pool: "0x3333333333333333333333333333333333333333",
  relayerUrl: "https://relayer.example",
  relayerSubmissionKey: "0x1234",
} as Config;
const storageKey = (id: string) =>
  `seal:account:v1:${config.chainId}:${config.deploymentId}:${id}`;

/** Every Web Storage key the app writes for one account, as found by grepping apps/web/src. */
const accountKeys = (id: string) => [
  storageKey(id),
  `seal:account-bundles:v1:${id}`,
  `seal:account-access:${id}`,
  `seal:account-profile:${id}`,
  `seal:account-device-identity:v1:${id}`,
  `seal:account-rates:v1:${storageKey(id)}`,
  `seal:backup-choice:${id}`,
  `seal:backup-due:${id}`,
  `seal:backup-record:${id}`,
  `seal:backup-record:relayer:${id}`,
  `seal:backup-log:${id}`,
  `seal:backup-reminder-later:v1:${id}`,
  `seal:password-check:v2:${id}`,
  `seal:deposit-addresses:v1:${storageKey(id)}`,
  `seal:device-unlock:${storageKey(id)}`,
];

/** Device-wide keys that name no account, in localStorage. */
const deviceKeys = [
  // Unlock session: account-session.ts, today and under any later name.
  "seal:unlock-shared:v1",
  "seal:last-activity:v1",
  `seal:active-account:v1:${config.chainId}:${config.deploymentId}`,
  "seal:wallet-connection",
  // Recent withdrawal addresses, before they moved into the account vault.
  `seal:withdraw-destinations:${config.chainId}`,
  // Delivery cursors named only by the account's key fingerprint.
  `seal:transfer-delivery:v2:${config.chainId}:${config.pool}:https://relayer.example:0123456789abcdef:fedcba9876543210`,
  "seal:demo-account:v3:sandbox",
  "seal:preview-accrual:v1:sandbox",
  "seal:preview-seen:v1:sandbox",
  `seal:preview-rates:v1:${config.chainId}:0xaave`,
  "seal:proof-timing:v1:browser:withdraw",
  "seal:intent-peers:v1",
  `seal:relayer-stats:v1:${config.chainId}:${config.pool}`,
  "seal:public-usd-prices:v1",
  "seal:public-onchain-prices:v1:1",
  `seal:public-vault-rates:v1:${config.chainId}:${config.pool}`,
  "seal:loop-market:v1",
  "seal:dismissed-updates",
  "seal:webkit-notice-dismissed:v1",
  // A name no release writes yet: clearing goes by prefix, not by a list.
  "seal:something-new:v9",
];
/** Tab keys, in sessionStorage. */
const tabKeys = [
  "seal:unlock:v2",
  "seal:unlock:v3",
  "seal:claim-link",
  "seal:payment-link",
  "seal:rpc-settings-return",
  "seal:reloaded-for-release",
];
/** Settings a person chose for this browser: they name no account and stay. */
const preferences = [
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
  `seal:rpc:v1:${config.chainId}:network`,
  `seal:rpc:v1:${config.chainId}:network:history`,
  `seal:relayer:v1:${config.chainId}:${config.pool}`,
  `seal:relayers:v1:${config.chainId}:${config.pool}`,
  `seal:relayer-history:v1:${config.chainId}`,
  "seal:gas-station:rpc:v1:ethereum",
  "seal:gas-station:rpc:v1:base",
  `seal:swap-makers:v1:${config.chainId}:${config.pool}`,
  // Not a setting: the lock time a frozen tab reads when it wakes (KEPT_SIGNALS).
  "seal:locked-at:v1",
];
/** Every IndexedDB database the app opens, and one a later release might. */
const databases = [
  "seal-accounts",
  "seal-account-unlock-v2",
  "seal-account-device-unlocks-v1",
  "seal-account-backup-v1",
  "seal-pool-history",
  "seal-hash-pool-history",
  "seal-account-unlock-v3",
];

/** Each database's stores, as the module that owns it creates them. */
const stores: Record<string, string[]> = {
  "seal-accounts": ["encrypted", "accounts"],
  "seal-account-backup-v1": ["folders"],
  "seal-pool-history": ["extents", "chunks"],
  "seal-hash-pool-history": ["snapshots"],
};
function openDatabase(name: string) {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => {
      for (const store of stores[name] ?? ["keys"])
        request.result.createObjectStore(store);
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(request.error);
  });
}
async function put(name: string, key: string, value: unknown) {
  const db = await openDatabase(name);
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction("keys", "readwrite");
    tx.objectStore("keys").put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}
async function storedKeys(name: string) {
  const db = await openDatabase(name);
  const found = await new Promise<string[]>((resolve) => {
    const request = db.transaction("keys").objectStore("keys").getAllKeys();
    request.onsuccess = () => resolve(request.result as string[]);
  });
  db.close();
  return found;
}

async function populate() {
  for (const key of [
    ...accountKeys(A),
    ...accountKeys(B),
    ...deviceKeys,
    ...preferences,
  ])
    localStorage.setItem(key, "{}");
  for (const key of tabKeys) sessionStorage.setItem(key, "{}");
  for (const name of databases) (await openDatabase(name)).close();
}
const seal = (key: string) => /^seal[:.-]/.test(key);

// These storage fixtures contain placeholder values, not decryptable account records.
function verified(ids: string[]) {
  const verification = new RemovalVerification(ids);
  vi.spyOn(verification, "consume").mockResolvedValue({
    credentials: [],
    pins: [],
  });
  return verification;
}

it("a clear without verification leaves all accounts and settings intact", async () => {
  await populate();
  const before = keys(localStorage);
  await expect(
    clearAccountData(new RemovalVerification([A, B])),
  ).rejects.toThrow();
  expect(keys(localStorage)).toEqual(before);
  expect(await indexedDB.databases()).toHaveLength(databases.length);
});

it("clearing the device leaves no SEAL key or database but its settings", async () => {
  await populate();
  const verification = verified([A, B]);
  await clearAccountData(verification);
  expect(verification.consume).toHaveBeenCalledWith("all");
  expect(keys(localStorage).filter(seal).sort()).toEqual(
    [...preferences].sort(),
  );
  expect(keys(sessionStorage).filter(seal)).toEqual([]);
  const left = await indexedDB.databases();
  expect(
    left.map((db) => db.name).filter((name) => name?.startsWith("seal")),
  ).toEqual([]);
});

it("clearing without indexedDB.databases() still deletes every known database", async () => {
  await populate();
  const factory = indexedDB;
  const list = factory.databases.bind(factory);
  vi.stubGlobal(
    "indexedDB",
    Object.assign(Object.create(factory), {
      databases: undefined,
      deleteDatabase: factory.deleteDatabase.bind(factory),
      open: factory.open.bind(factory),
    }),
  );
  await clearAccountData(verified([A, B]));
  const left = (await list()).map((db) => db.name);
  // Only the name no release writes yet is beyond the maintained list.
  expect(left).toEqual(["seal-account-unlock-v3"]);
});

it("the settings kept and the databases listed match what the app writes", () => {
  // Every database the app opens is in the backstop list.
  const source = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return source(path);
      return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
    });
  const opened = new Set<string>();
  for (const file of source(join(__dirname)))
    for (const match of readFileSync(file, "utf8").matchAll(
      /const DATABASE = "([^"]+)"/g,
    ))
      opened.add(match[1]);
  expect(opened.size).toBeGreaterThan(0);
  for (const name of opened) expect(KNOWN_DATABASES).toContain(name);
  for (const name of KNOWN_DATABASES) expect(databases).toContain(name);
  // Each kept setting is one this test populates.
  for (const kept of DEVICE_PREFERENCES)
    expect(preferences.some((key) => key.startsWith(kept))).toBe(true);
});

it("removing one account deletes every key and record named for it, and no other", async () => {
  await populate();
  localStorage.setItem(
    `seal:active-account:v1:${config.chainId}:${config.deploymentId}`,
    JSON.stringify({ address: A }),
  );
  for (const id of [A, B])
    await put("seal-account-device-unlocks-v1", `${storageKey(id)}:permit`, {});
  const verification = verified([A]);
  await removeAccountFromDevice(A, verification);
  expect(verification.consume).toHaveBeenCalledWith(A);
  const left = keys(localStorage);
  for (const key of accountKeys(A)) expect(left).not.toContain(key);
  for (const key of accountKeys(B)) expect(left).toContain(key);
  expect(left.some((key) => key.toLowerCase().includes(A.slice(2)))).toBe(
    false,
  );
  expect(await storedKeys("seal-account-device-unlocks-v1")).toEqual([
    `${storageKey(B)}:permit`,
  ]);
});

it("starting the app deletes the keys no account could be removed by", () => {
  const retired = [
    `seal:withdraw-destinations:${config.chainId}`,
    "seal:withdraw-destinations:sandbox",
    `seal:transfer-delivery:v2:${config.chainId}:${config.pool}:https://relayer.example:0123456789abcdef:fedcba9876543210`,
  ];
  const current = [`seal:backup-due:${A}`, "seal:language"];
  for (const key of [...retired, ...current]) localStorage.setItem(key, "{}");
  forgetRetiredKeys();
  expect(keys(localStorage).sort()).toEqual([...current].sort());
});
