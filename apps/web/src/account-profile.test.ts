import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import {
  exportAccountFile,
  finishNewAccount,
  prepareNewAccount,
  readAccessRecord,
  readAccountFile,
  recoveryPhrase,
  renamePrivateAccount,
  restorePrivateAccount,
  unlockPrivateAccount,
} from "./private-account";
import {
  listSavedAccounts,
  profileKey,
  readAccountProfile,
  saveAccountProfile,
} from "./account-profile";
import { removeAccountFromDevice } from "./account-clear";
import { RemovalVerification } from "./account-removal";
import { accountAddress } from "./account-root";
import { avatarSeed } from "./avatar-seed";
import { KDF_LIMITS } from "./account-file";
import {
  accountStorageKeys,
  initializeAccountStorage,
  readAccountStorage,
  writeAccountStorage,
} from "./account-storage";
import { accountLockReleased } from "./storage";
import { recordPasswordCheck } from "./account-backup-status";
import { rememberAccount } from "./account-access";
import type { Config, Session } from "./types";

const config = {
  version: 1,
  chainId: 11155111,
  deploymentId: "account-profile-test",
} as Config;
const cost = { memoryKiB: KDF_LIMITS.minMemoryKiB, passes: 1 };
const password = "maple orbit kettle violin harbor canyon";
const sessions: Session[] = [];
const track = (session: Session) => {
  sessions.push(session);
  return session;
};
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
let held: Map<string, Promise<unknown>>;
beforeEach(async () => {
  held = new Map();
  vi.stubGlobal("navigator", {
    locks: {
      request: (
        name: string,
        options: LockOptions | LockGrantedCallback<unknown>,
        callback?: LockGrantedCallback<unknown>,
      ) => {
        const action = typeof options === "function" ? options : callback!;
        if (
          typeof options === "object" &&
          options.ifAvailable &&
          held.has(name)
        )
          return Promise.resolve(action(null));
        const result = (held.get(name) || Promise.resolve()).then(() =>
          action({ name, mode: "exclusive" }),
        );
        held.set(name, result);
        void result
          .finally(() => {
            if (held.get(name) === result) held.delete(name);
          })
          .catch(() => {});
        return result;
      },
      query: async () => ({
        held: [...held.keys()].map((name) => ({ name, mode: "exclusive" })),
        pending: [],
      }),
    },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw new Error("No network access allowed");
    }),
  );
  vi.stubGlobal("localStorage", storage());
  vi.stubGlobal("sessionStorage", storage());
  vi.stubGlobal("indexedDB", new IDBFactory());
  await initializeAccountStorage();
});
afterEach(async () => {
  for (const session of sessions.splice(0)) await lockSession(session);
  vi.unstubAllGlobals();
});
async function lockSession(session: Session) {
  session.releaseLock?.();
  await accountLockReleased(session.storageKey);
}
async function create(name?: string) {
  const account = await prepareNewAccount(config, password, { cost, name });
  const rawKey = account.rawKey.slice();
  const phrase = account.phrase;
  const session = track(await finishNewAccount(account));
  return { session, rawKey, phrase };
}
const mainAddress = async (session: Session) =>
  accountAddress(session.vault.keys);

async function remove(id: string) {
  const verification = new RemovalVerification([id]);
  await verification.verify({ password });
  await removeAccountFromDevice(id, verification);
}

it("saves a profile beside the access record: the main address and its identicon, nothing secret", async () => {
  const { session } = await create("Account 1");
  const before = await readAccountStorage(
    `seal:account-access:${session.address}`,
  );
  expect(await saveAccountProfile(session)).toBe(true);
  // Unchanged: nothing is written again.
  expect(await saveAccountProfile(session)).toBe(false);
  const address = await mainAddress(session);
  const profile = await readAccountProfile(session.address);
  expect(profile).toEqual({
    format: "seal-account-profile",
    version: 1,
    id: session.address,
    address,
    avatar: avatarSeed(address),
  });
  // The access record, the only way in, is left exactly as it was.
  expect(
    await readAccountStorage(`seal:account-access:${session.address}`),
  ).toBe(before);
  const stored = (await readAccountStorage(profileKey(session.address)))!;
  expect(stored).not.toContain(password);
  expect(stored).not.toContain(String(session.vault.keys.recoveryKey));
  // Listed while locked, with what the switcher shows.
  await lockSession(session);
  expect(await listSavedAccounts()).toEqual([
    {
      id: session.address,
      name: "Account 1",
      label: "Account 1",
      createdAt: (await readAccessRecord(session.address))!.createdAt,
      address,
      avatar: avatarSeed(address),
    },
  ]);
});

it("ignores a profile that names another account's address or a different identicon", async () => {
  const { session: first } = await create("Account 1");
  const { session: second } = await create("Account 2");
  await saveAccountProfile(first);
  const other = await mainAddress(second);
  const forged = {
    format: "seal-account-profile",
    version: 1,
    id: first.address,
    address: other,
    avatar: avatarSeed(other),
  };
  await writeAccountStorage(profileKey(first.address), JSON.stringify(forged));
  expect(await readAccountProfile(first.address)).toBeNull();
  const own = await mainAddress(first);
  await writeAccountStorage(
    profileKey(first.address),
    JSON.stringify({ ...forged, address: own, avatar: "something else" }),
  );
  expect(await readAccountProfile(first.address)).toBeNull();
  // Without a profile the account is still listed, with no address to send to.
  const listed = await listSavedAccounts();
  expect(listed.find((a) => a.id === first.address)?.address).toBeUndefined();
  // Opening it writes the right one again.
  expect(await saveAccountProfile(first)).toBe(true);
  expect((await readAccountProfile(first.address))?.address).toBe(own);
});

it("lists generic names as Account N by creation order", async () => {
  const { session: older } = await create("Private account");
  const { session: newer } = await create("My account");
  const listed = await listSavedAccounts();
  expect(listed.map((a) => [a.id, a.label, a.name])).toEqual([
    [older.address, "Account 1", "Private account"],
    [newer.address, "Account 2", "My account"],
  ]);
});

it("renames the open account everywhere: its access record, its vault and its account file", async () => {
  const { session, rawKey } = await create("Account 1");
  await renamePrivateAccount(session.address, "  Rainy   day ", session);
  expect((await readAccessRecord(session.address))!.name).toBe("Rainy day");
  expect(session.vault.access?.name).toBe("Rainy day");
  expect(session.name).toBe("Rainy day");
  const { text } = await exportAccountFile(session);
  const { document } = await readAccountFile(text, session.encryptionKey);
  expect(document.name).toBe("Rainy day");
  await expect(
    renamePrivateAccount(session.address, "x".repeat(41), session),
  ).rejects.toThrow("40 characters");
  rawKey.fill(0);
});

it("renames a locked account; it takes the name when it next opens, and older copies still merge", async () => {
  const { session, phrase } = await create("Account 1");
  // A copy saved before the rename, as an account file or a backup would be.
  const { text: before } = await exportAccountFile(session);
  await lockSession(session);
  await renamePrivateAccount(session.address, "Savings");
  expect((await readAccessRecord(session.address))!.name).toBe("Savings");
  const opened = await unlockPrivateAccount(config, session.address, {
    password,
  });
  track(opened.session);
  opened.vaultKey.fill(0);
  expect(opened.session.vault.access?.name).toBe("Savings");
  expect(opened.session.name).toBe("Savings");
  // Restoring the older file into the renamed account merges it, and keeps this device's name.
  const words = await recoveryPhrase(opened.session);
  expect(words).toBe(phrase);
  const restored = await restorePrivateAccount(config, phrase, password, {
    current: opened.session,
    files: [before],
    cost,
  });
  restored.vaultKey.fill(0);
  expect(restored.session.vault.access?.name).toBe("Savings");
  expect((await readAccessRecord(session.address))!.name).toBe("Savings");
});

it("restores a new account under the next default name unless its file names one", async () => {
  const { session, phrase } = await create("Spending");
  const { text } = await exportAccountFile(session);
  await lockSession(session);
  await remove(session.address);
  // From the words alone: the name this device offers.
  const fromWords = await restorePrivateAccount(config, phrase, password, {
    cost,
    name: "Account 4",
  });
  track(fromWords.session);
  fromWords.vaultKey.fill(0);
  expect((await readAccessRecord(session.address))!.name).toBe("Account 4");
  await lockSession(fromWords.session);
  await remove(session.address);
  // With its file: the file's own name.
  const fromFile = await restorePrivateAccount(config, phrase, password, {
    cost,
    files: [text],
    name: "Account 4",
  });
  track(fromFile.session);
  fromFile.vaultKey.fill(0);
  expect((await readAccessRecord(session.address))!.name).toBe("Spending");
  expect(fromFile.session.vault.access?.name).toBe("Spending");
});

it("removes one account from this device and leaves the others", async () => {
  const { session: keep } = await create("Account 1");
  const { session: gone } = await create("Account 2");
  await saveAccountProfile(keep);
  await saveAccountProfile(gone);
  recordPasswordCheck(gone.address);
  recordPasswordCheck(keep.address);
  rememberAccount(config, gone);
  // Open in a tab: refused, nothing removed.
  await expect(remove(gone.address)).rejects.toThrow("open in another tab");
  expect(await readAccessRecord(gone.address)).not.toBeNull();
  await lockSession(gone);
  await expect(
    removeAccountFromDevice(
      gone.address,
      new RemovalVerification([gone.address]),
    ),
  ).rejects.toThrow("changed");
  expect(await readAccessRecord(gone.address)).not.toBeNull();
  await remove(gone.address);
  expect(await readAccessRecord(gone.address)).toBeNull();
  expect(await readAccountStorage(gone.storageKey)).toBeNull();
  expect(await readAccountProfile(gone.address)).toBeNull();
  expect(accountStorageKeys().some((key) => key.includes(gone.address))).toBe(
    false,
  );
  for (let i = 0; i < localStorage.length; i++)
    expect(localStorage.key(i)).not.toContain(gone.address);
  // The last-opened pointer named it, so it goes too.
  expect(
    [...Array(localStorage.length).keys()].some((i) =>
      localStorage.key(i)!.startsWith("seal:active-account:"),
    ),
  ).toBe(false);
  // The other account is untouched.
  expect((await listSavedAccounts()).map((a) => a.id)).toEqual([keep.address]);
  expect(await readAccountStorage(keep.storageKey)).not.toBeNull();
  expect(await readAccountProfile(keep.address)).not.toBeNull();
  expect(
    localStorage.getItem(`seal:password-check:v2:${keep.address}`),
  ).not.toBeNull();
});
