/** A restore that merges several account copies keeps every copy's app records. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import {
  exportAccountFile,
  finishNewAccount,
  mergeRecoveredBackups,
  prepareNewAccount,
  readAccountFile,
  restorePrivateAccount,
  unlockPrivateAccount,
  type NewAccount,
} from "./private-account";
import { KDF_LIMITS, sealAccountFile } from "./account-file";
import { encodeAccountDocument } from "./account-document";
import { depositGate } from "./account-root";
import { initializeAccountStorage } from "./account-storage";
import { accountLockReleased } from "./storage";
import { saveWallets } from "./app-wallet";
import { upsertContact } from "./contacts";
import { paymentAddress } from "./files";
import { importedKey, keptWallets, withWallet } from "./ethereum-wallets";
import { h32 } from "../test-support/pool-state";
import type { Config, Session } from "./types";

const POOL = "0x00000000000000000000000000000000000000a1";
const SEAL = { chainId: 11155111, pool: POOL };
// `sealPool` names the deployment's hash-based pool (deploymentPool in multichain-account.ts).
const config = {
  version: 1,
  chainId: 11155111,
  pool: "0x0000000000000000000000000000000000000031",
  deploymentId: "private-account-test",
  sealPool: SEAL,
} as unknown as Config;
/** A received note: only the account's own copy knows it. */
const received = (byte: number) => ({
  position: h32(0x10),
  shares: String(byte),
  cm: h32(byte),
  blind: [1, 2, 3, 4, 5, 6, 7],
  source: "received" as const,
});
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
/** A second device or origin: nothing of this account is saved there. */
async function freshDevice() {
  for (const session of sessions.splice(0)) {
    session.releaseLock?.();
    await accountLockReleased(session.storageKey);
  }
  vi.stubGlobal("localStorage", storage());
  vi.stubGlobal("sessionStorage", storage());
  vi.stubGlobal("indexedDB", new IDBFactory());
  await initializeAccountStorage();
}
beforeEach(async () => {
  const held = new Map<string, Promise<unknown>>();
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
    },
  });
  // Nothing in the account path may touch the network.
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw new Error("No network access allowed");
    }),
  );
  await freshDevice();
});
afterEach(async () => {
  for (const session of sessions.splice(0)) {
    session.releaseLock?.();
    await accountLockReleased(session.storageKey);
  }
  vi.unstubAllGlobals();
});

async function create(rootPhrase?: string) {
  const account: NewAccount = await prepareNewAccount(config, password, {
    cost,
    phrase: rootPhrase,
  });
  const phrase = account.phrase;
  const rawKey = account.rawKey.slice();
  const session = track(await finishNewAccount(account));
  return { account, phrase, rawKey, session };
}

const SECRET = "0x" + "42".repeat(32);
const addresses = (s: Session) =>
  keptWallets(s.vault.ethereumWallets).map((w) => w.address);
const importWallet = (s: Session) =>
  saveWallets(s, withWallet(s.vault.ethereumWallets, importedKey(SECRET)));
const wallet = importedKey(SECRET).address;

it("one file alone brings the imported wallet back", async () => {
  const { session, phrase } = await create();
  await importWallet(session);
  const { text } = await exportAccountFile(session);
  await freshDevice();
  const r = await restorePrivateAccount(config, phrase, password, {
    files: [text],
    cost,
  });
  track(r.session);
  expect(addresses(r.session)).toEqual([wallet]);
});

it("device transfer or chosen account file: an older relayer copy must not drop the imported wallet", async () => {
  const { session, phrase } = await create();
  const address = paymentAddress(session.vault.keys);
  session.vault.contacts = upsertContact(
    [],
    address,
    config.chainId,
    "Old name",
    1,
  );
  const activity = (id: number) => ({
    id: String(id),
    kind: "deposit" as const,
    token: "USDC" as const,
    amount: "10",
    timestamp: id,
    txHash: h32(id),
  });
  session.vault.activity = [activity(1)];
  const relayerCopy = (await exportAccountFile(session, { relayer: true }))
    .text;
  session.vault.contacts = upsertContact(
    session.vault.contacts,
    address,
    config.chainId,
    "New name",
    2,
  );
  session.vault.activity = [activity(2)];
  session.vault.sealWallet!.notes.push(received(0xd1));
  await importWallet(session);
  const chosen = (await exportAccountFile(session)).text;
  await freshDevice();
  const r = await restorePrivateAccount(config, phrase, password, {
    files: [relayerCopy],
    chosenFile: chosen,
    cost,
  });
  track(r.session);
  expect(r.skipped).toBe(0);
  // The pool state merged, so the chosen file was read.
  expect(r.session.vault.sealWallet!.notes).toEqual([received(0xd1)]);
  expect(r.session.vault.contacts).toMatchObject([
    { address, name: "New name" },
  ]);
  expect(r.session.vault.activity).toHaveLength(2);
  expect(r.session.vault.activity).toEqual(
    expect.arrayContaining([activity(1), activity(2)]),
  );
  expect(addresses(r.session)).toEqual([wallet]);
});

it("two devices' relayer copies: the newest one must not hide the other's imported wallet", async () => {
  const { session, phrase } = await create();
  await importWallet(session);
  const deviceA = (await exportAccountFile(session, { relayer: true })).text;
  await freshDevice();
  // Device B: same words, never saw A's import, uploads last.
  const b = await restorePrivateAccount(config, phrase, password, { cost });
  track(b.session);
  const deviceB = (await exportAccountFile(b.session, { relayer: true })).text;
  await freshDevice();
  // fetchAllBackups returns newest first.
  const c = await restorePrivateAccount(config, phrase, password, {
    files: [deviceB, deviceA],
    cost,
  });
  track(c.session);
  // What C backs up from now on.
  const next = await exportAccountFile(c.session, { relayer: true });
  const { document } = await readAccountFile(
    next.text,
    c.session.encryptionKey,
  );
  expect({
    vault: addresses(c.session),
    nextBackupHasWallet: JSON.stringify(document).includes(wallet),
  }).toEqual({ vault: [wallet], nextBackupHasWallet: true });
});

it("a copy with a newer version's record restores, and the next copy still carries it", async () => {
  const { session, phrase } = await create();
  const good = (await exportAccountFile(session)).text;
  await importWallet(session);
  const { document } = await readAccountFile(
    (await exportAccountFile(session)).text,
    session.encryptionKey,
  );
  const later = { amount: { $bigint: "5" } };
  Object.assign(document.pools[0].app!, { later });
  const newer = await sealAccountFile(
    session.encryptionKey,
    encodeAccountDocument(document),
  );
  await freshDevice();
  const r = await restorePrivateAccount(config, phrase, password, {
    files: [good, newer],
    cost,
  });
  expect(r.skipped).toBe(0);
  expect(addresses(r.session)).toEqual([wallet]);
  // Saved, opened again and exported.
  r.session.releaseLock?.();
  await accountLockReleased(r.session.storageKey);
  const opened = await unlockPrivateAccount(config, r.session.address, {
    password,
  });
  track(opened.session);
  const next = await readAccountFile(
    (await exportAccountFile(opened.session)).text,
    opened.session.encryptionKey,
  );
  expect(next.document.pools[0].app).toMatchObject({ later });
});

it("only words the person brings count as kept, not a transfer's or the open account's", async () => {
  const { session, phrase } = await create();
  const { text } = await exportAccountFile(session);
  await freshDevice();
  const moved = await restorePrivateAccount(config, phrase, password, {
    chosenFile: text,
    wordsFromDevice: true,
    cost,
  });
  track(moved.session);
  await mergeRecoveredBackups(config, moved.session, [text], () => {});
  expect(moved.session.vault.recoveryVerifiedAt).toBeUndefined();
  expect(depositGate(moved.session.vault)).toMatch("Check your recovery words");
  await freshDevice();
  const typed = await restorePrivateAccount(config, phrase, password, { cost });
  track(typed.session);
  expect(typed.session.vault.recoveryVerifiedAt).toBeGreaterThan(0);
});

it("the background retry of a restore keeps it too", async () => {
  const { session, phrase } = await create();
  const older = (await exportAccountFile(session, { relayer: true })).text;
  await importWallet(session);
  const withIt = (await exportAccountFile(session, { relayer: true })).text;
  await freshDevice();
  const r = await restorePrivateAccount(config, phrase, password, { cost });
  track(r.session);
  await mergeRecoveredBackups(config, r.session, [older, withIt], () => {});
  expect(addresses(r.session)).toEqual([wallet]);
});
