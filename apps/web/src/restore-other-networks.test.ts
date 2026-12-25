/**
 * A restore on one network, then the account opened on another. The restore reads only the open
 * network's relayers and memos; every other network asks its own relayers for copies and reads its
 * memos again the first time it opens here (restore-checks.ts), and the entries the copies held for
 * it never keep their memo position.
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
import { vaultKeysFromPhrase } from "./account-root";
import { initializeAccountStorage } from "./account-storage";
import { deriveBackupKeys } from "./account-backup-crypto";
import { backupRelayers, fetchAllBackups } from "./account-backup-relayer";
import {
  markBackupRestorePending,
  startAutoBackup,
} from "./account-auto-backup";
import { accountLockReleased, saveVault } from "./storage";
import { sampleState } from "../test-support/pool-state";
import type { Config, Session } from "./types";

/** A relayer that keeps backups honestly. Every relayer serves one chain, so each network has its own. */
class Relayer {
  slots = new Map<string, Record<string, unknown>>();
  constructor(readonly url: string) {}
  handle(path: string, init: RequestInit = {}) {
    const json = (status: number, value: unknown) =>
      new Response(JSON.stringify(value), { status });
    if (path === "/archive/backup/info")
      return json(200, { format: "seal-backup-v2" });
    const [id, action] = path.split("/").slice(3);
    const slot = this.slots.get(id);
    if (init.method !== "POST")
      return slot
        ? json(200, { format: "seal-backup-v2", id, ...slot })
        : json(404, {});
    if (action === "erase") {
      if (!slot) return json(404, {});
      this.slots.set(id, {
        state: "erased",
        token: JSON.parse(String(init.body)).token,
      });
      return json(200, { erased: true });
    }
    if (slot) return json(409, {});
    this.slots.set(id, { state: "stored", ...JSON.parse(String(init.body)) });
    return json(200, { stored: true });
  }
}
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
const fast = { relayer: () => 10 ** 9, soon: () => 5, folder: 5, tick: 10 };
const sessions: Session[] = [];
const track = (session: Session) => (sessions.push(session), session);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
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
let relayers: { ethereum: Relayer; base: Relayer };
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
  relayers = {
    ethereum: new Relayer(ethereum.relayerUrl!),
    base: new Relayer(base.relayerUrl!),
  };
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
  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const relayer = Object.values(relayers).find((r) => r.url === url.origin);
      if (!relayer) throw new TypeError("Failed to fetch " + url.origin);
      return relayer.handle(url.pathname, init);
    },
  );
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

/** Opened on Ethereum, then used on Base: an RFQ note and an unclaimed payment, backed up there. */
async function usedOnBase() {
  const account = await prepareNewAccount(ethereum, password, { cost });
  const phrase = account.phrase;
  const first = track(await finishNewAccount(account));
  let stop = startAutoBackup(ethereum, first, fast);
  await vi.waitFor(() => expect(relayers.ethereum.slots.size).toBe(1), 20_000);
  stop();
  await pause(50);
  await close();
  const { session } = await unlockPrivateAccount(base, account.id, {
    password,
  });
  track(session);
  stop = startAutoBackup(base, session, fast);
  const sample = sampleState();
  session.vault.sealWallet!.sent.push(sample.sent[0]);
  session.vault.sealWallet!.notes.push({ ...sample.notes[0], source: "rfq" });
  await saveVault(session);
  await vi.waitFor(async () => {
    const copies = (await backupsOf(phrase, base)).copies;
    expect(copies.length).toBeGreaterThan(0);
  }, 20_000);
  await pause(300);
  stop();
  await close();
  return { phrase, id: account.id };
}
async function backupsOf(phrase: string, config: Config) {
  const { root } = await vaultKeysFromPhrase(phrase);
  return fetchAllBackups(
    await deriveBackupKeys(root.backupSecret),
    await backupRelayers(config),
  );
}
/** What RestoreAccountFlow does with typed words: `find`, then `restore`. */
async function restoreOn(config: Config, phrase: string) {
  const found = await backupsOf(phrase, config);
  const result = await restorePrivateAccount(config, phrase, password, {
    files: found.copies.map((copy) => copy.text),
    cost,
  });
  if (found.unavailable.length) await markBackupRestorePending(result.session);
  track(result.session);
  return { found, session: result.session };
}
const held = (session: Session) => ({
  sent: session.vault.sealWallet!.sent.length,
  notes: session.vault.sealWallet!.notes.length,
});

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

it("restored on Ethereum, Base asks its own relayers for copies when it opens", async () => {
  const { phrase, id } = await usedOnBase();
  await freshDevice();
  const { found, session } = await restoreOn(ethereum, phrase);
  expect(found.copies).toHaveLength(1);
  expect(found.unavailable).toEqual([]);
  let stop = startAutoBackup(ethereum, session, fast);
  await pause(300);
  stop();
  await close();
  const opened = await unlockPrivateAccount(base, id, { password });
  track(opened.session);
  stop = startAutoBackup(base, opened.session, fast);
  try {
    await vi.waitFor(
      () => expect(held(opened.session)).toEqual({ sent: 1, notes: 1 }),
      { timeout: 10_000, interval: 50 },
    );
  } finally {
    stop();
  }
}, 60_000);

it("restored on Base, the same words bring Base's records back", async () => {
  const { phrase } = await usedOnBase();
  await freshDevice();
  const { session } = await restoreOn(base, phrase);
  expect(held(session)).toEqual({ sent: 1, notes: 1 });
}, 60_000);

it("restored on Ethereum, Base reads its memos again even when its relayers hold nothing", async () => {
  // Used on both networks on this device: Base's memo scan passed 40 events here.
  const account = await prepareNewAccount(ethereum, password, { cost });
  track(await finishNewAccount(account));
  await close();
  const used = await unlockPrivateAccount(base, account.id, { password });
  track(used.session);
  used.session.vault.sealWallet!.memosScanned = 40;
  await saveVault(used.session);
  await close();
  // Restored on Ethereum, on this device: no copy anywhere holds Base's entry.
  const { found } = await restoreOn(ethereum, account.phrase);
  expect(found.copies).toEqual([]);
  await close();
  const opened = await unlockPrivateAccount(base, account.id, { password });
  track(opened.session);
  expect(opened.session.vault.sealWallet!.memosScanned).toBe(40);
  const stop = startAutoBackup(base, opened.session, fast);
  try {
    await vi.waitFor(
      () => expect(opened.session.vault.sealWallet!.memosScanned).toBe(0),
      { timeout: 10_000, interval: 50 },
    );
  } finally {
    stop();
  }
}, 60_000);
