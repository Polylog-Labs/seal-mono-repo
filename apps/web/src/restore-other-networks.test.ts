/**
 * A restore on one network, then the account opened on another. A copy is never trusted to be
 * current on any network: the entries a restore keeps for the other networks never keep their memo
 * position, so each network reads every memo again when it next opens.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import {
  exportAccountFile,
  finishNewAccount,
  prepareNewAccount,
  restorePrivateAccount,
  unlockPrivateAccount,
} from "./private-account";
import { KDF_LIMITS } from "./account-file";
import { initializeAccountStorage } from "./account-storage";
import { accountLockReleased, saveVault } from "./storage";
import type { Config, Session } from "./types";

const deployment = (chainId: number, pool: string, relayerUrl: string) =>
  ({
    version: 1,
    chainId,
    pool,
    relayerUrl,
    deploymentId: "mainnet-" + chainId,
    sealPool: { chainId, pool },
  }) as unknown as Config;
const ethereum = deployment(
  1,
  "0x00000000000000000000000000000000000000a1",
  "https://ethereum.relayer.example",
);
const base = deployment(
  8453,
  "0x00000000000000000000000000000000000000b2",
  "https://base.relayer.example",
);
const cost = { memoryKiB: KDF_LIMITS.minMemoryKiB, passes: 1 };
const password = "maple orbit kettle violin harbor canyon";
const sessions: Session[] = [];
const track = (session: Session) => (sessions.push(session), session);
const storage = () => {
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
};
async function close() {
  for (const session of sessions.splice(0)) {
    session.releaseLock?.();
    await accountLockReleased(session.storageKey);
  }
}
/** A second device: nothing of this account is saved there. */
async function freshDevice() {
  await close();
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
  await freshDevice();
});
afterEach(async () => {
  await close();
  vi.unstubAllGlobals();
});

/** An account used on both networks, whose memo scans passed 40 events on each: its account file. */
async function scannedOnBoth() {
  const account = await prepareNewAccount(ethereum, password, { cost });
  const phrase = account.phrase;
  const first = track(await finishNewAccount(account));
  first.vault.sealWallet!.memosScanned = 40;
  await saveVault(first);
  await close();
  const { session } = await unlockPrivateAccount(base, account.id, {
    password,
  });
  track(session);
  session.vault.sealWallet!.memosScanned = 40;
  await saveVault(session);
  const { text } = await exportAccountFile(session);
  return { phrase, id: account.id, text };
}

it("a restore made on Ethereum reads Base's memos again too", async () => {
  const { phrase, id, text } = await scannedOnBoth();
  await freshDevice();
  const restored = await restorePrivateAccount(ethereum, phrase, password, {
    files: [text],
    cost,
  });
  track(restored.session);
  expect(restored.session.vault.sealWallet!.memosScanned).toBe(0);
  await close();
  const opened = await unlockPrivateAccount(base, id, { password });
  track(opened.session);
  expect(opened.session.vault.sealWallet!.memosScanned).toBe(0);
});

it("a restore made on Base reads Base's memos again", async () => {
  const { phrase, text } = await scannedOnBoth();
  await freshDevice();
  const restored = await restorePrivateAccount(base, phrase, password, {
    files: [text],
    cost,
  });
  track(restored.session);
  expect(restored.session.vault.sealWallet!.memosScanned).toBe(0);
});
