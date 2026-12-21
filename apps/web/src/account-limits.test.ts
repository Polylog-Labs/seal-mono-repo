/**
 * Regression tests for #368, #377 and #383(a) on a real session: the room a nearly full account
 * keeps, an export this device can't save, a restore given a copy of another deployment or a merge
 * too large to save, and the multi-network registry under concurrent changes.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { emptyPositionWalletState } from "@seal-pool/sdk/stark";
import {
  exportAccountFile,
  finishNewAccount,
  prepareNewAccount,
  readAccountFile,
  restorePrivateAccount,
  type NewAccount,
} from "./private-account";
import { KDF_LIMITS, importVaultKey, sealAccountFile } from "./account-file";
import { initializeAccountStorage } from "./account-storage";
import {
  ACCOUNT_HEADROOM_BYTES,
  AccountNearlyFullError,
  VaultSizeError,
  accountLockReleased,
  decryptVault,
  saveVault,
  savedVaultBytes,
} from "./storage";
import { readAccountStorage } from "./account-storage";
import { sealWalletStorage } from "./wallet-storage";
import {
  dropRegistryEntries,
  registryEntries,
  retainRegistryEntries,
} from "./multichain-account";
import { encodeAccountDocument, poolKey } from "./account-document";
import { decode, encode, MAX_ACCOUNT_BYTES } from "./account-codec";
import { h32, inFlightRecord, sampleState } from "../test-support/pool-state";
import type { Config, Session } from "./types";

const hooks = vi.hoisted(() => ({
  /** Runs before each write to account storage, with the record's name. */
  write: undefined as undefined | ((context: string) => Promise<void>),
}));
vi.mock("./account-storage", async (original) => {
  const actual = await original<typeof import("./account-storage")>();
  return {
    ...actual,
    writeAccountStorage: async (
      ...args: Parameters<typeof actual.writeAccountStorage>
    ) => {
      await hooks.write?.(args[0]);
      return actual.writeAccountStorage(...args);
    },
  };
});

const POOL = "0x00000000000000000000000000000000000000a1";
const SEAL = { chainId: 11155111, pool: POOL };
const config = {
  version: 1,
  chainId: 11155111,
  pool: "0x0000000000000000000000000000000000000031",
  deploymentId: "account-limits-test",
  sealPool: SEAL,
} as unknown as Config;
const cost = { memoryKiB: KDF_LIMITS.minMemoryKiB, passes: 1 };
const password = "maple orbit kettle violin harbor canyon";
const hx = (n: number) => "0x" + n.toString(16).padStart(64, "0");
const received = (byte: number) => ({
  position: h32(0x10),
  shares: String(byte),
  cm: h32(byte),
  blind: [1, 2, 3, 4, 5, 6, 7],
  source: "received" as const,
});
/** `count` open orders, each with a proof as large as a real one. */
const orders = (from: number, count: number) => {
  const [order] = sampleState({ proofBytes: 79_300 }).intents;
  return Array.from({ length: count }, (_, i) => ({
    ...order,
    id: hx(from + i),
    nullifiers: [hx(from + 0x10_000 + i)],
  }));
};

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
  hooks.write = undefined;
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
    vi.fn(() => {
      throw new Error("No network access allowed");
    }),
  );
  await freshDevice();
});
afterEach(async () => {
  hooks.write = undefined;
  for (const session of sessions.splice(0)) {
    session.releaseLock?.();
    await accountLockReleased(session.storageKey);
  }
  vi.unstubAllGlobals();
});

async function create() {
  const account: NewAccount = await prepareNewAccount(config, password, {
    cost,
  });
  const phrase = account.phrase;
  const key = await importVaultKey(account.rawKey.slice());
  const session = track(await finishNewAccount(account));
  return { phrase, key, session };
}

it("near the size limit, waits with new payments and still saves a cancellation and a withdrawal (#368)", async () => {
  const { session } = await create();
  session.vault.sealWallet!.intents = orders(0xa000, 33);
  await saveVault(session);
  expect(savedVaultBytes(session)).toBeGreaterThan(
    MAX_ACCOUNT_BYTES - ACCOUNT_HEADROOM_BYTES,
  );
  const wallet = await sealWalletStorage(session, SEAL);
  const adding = (record: ReturnType<typeof inFlightRecord>) => {
    const next = structuredClone(session.vault.sealWallet!);
    next.inFlight.push(record);
    return next;
  };
  const kept = session.vault.sealWallet;
  await expect(
    wallet.save(adding(inFlightRecord(0x60, "proved", 79_300))),
  ).rejects.toBeInstanceOf(AccountNearlyFullError);
  expect(session.vault.sealWallet).toBe(kept);
  const cancel = {
    ...inFlightRecord(0x70, "proved", 79_300),
    operation: "split" as const,
    nullifiers: [hx(0xa000 + 0x10_000), h32(0x71)],
  };
  await wallet.save(adding(cancel));
  const withdrawal = {
    ...inFlightRecord(0x80, "proved", 79_300),
    operation: "withdraw" as const,
  };
  await wallet.save(adding(withdrawal));
  const saved = await decryptVault(
    (await readAccountStorage(session.storageKey))!,
    session.encryptionKey,
  );
  expect(saved.sealWallet!.inFlight.map((r) => r.id)).toEqual([
    cancel.id,
    withdrawal.id,
  ]);
}, 60_000);

it("exports the account file when this device can't save it (#368)", async () => {
  const { session, key } = await create();
  session.vault.sealWallet!.notes.push(received(0xd1));
  hooks.write = async (context) => {
    if (context === session.storageKey)
      throw new DOMException(
        "The quota has been exceeded.",
        "QuotaExceededError",
      );
  };
  await expect(saveVault(session)).rejects.toThrow(/quota/);
  const { text } = await exportAccountFile(session);
  hooks.write = undefined;
  const { document } = await readAccountFile(text, key);
  expect(document.pools[0].state.notes).toContainEqual(received(0xd1));
});

it("restores the other copies when one holds another deployment's records, and says so (#377)", async () => {
  const { session, phrase, key } = await create();
  const creationBlock = {
    chainId: config.chainId,
    deploymentId: config.deploymentId,
    number: 5,
    hash: h32(0x05),
  };
  session.vault.creationBlock = creationBlock;
  session.vault.sealWallet!.notes = [received(0xd5)];
  await saveVault(session);
  const good = await exportAccountFile(session);
  // The same pool's records, saved under another deployment's creation block.
  const { document } = await readAccountFile(good.text, key);
  const [entry] = document.pools;
  const app = decode(entry.app!) as Record<string, unknown>;
  const foreign = await sealAccountFile(
    key,
    encodeAccountDocument({
      ...document,
      pools: [
        {
          ...entry,
          state: { ...entry.state, notes: [received(0xd6)] },
          app: encode({
            ...app,
            creationBlock: { ...creationBlock, deploymentId: "elsewhere" },
          }),
        },
      ],
    }),
  );
  await freshDevice();
  const restored = await restorePrivateAccount(config, phrase, password, {
    files: [foreign, good.text],
    cost,
  });
  track(restored.session);
  expect(restored.skipped).toBe(1);
  expect(restored.skippedCopies.get(0)).toMatch(/another deployment/);
  expect(restored.session.vault.sealWallet!.notes).toEqual([received(0xd5)]);
  expect(restored.session.vault.creationBlock).toEqual(creationBlock);
  // Into the open account, which knows its creation block. Before: "Cannot merge creation blocks
  // from different deployments", and nothing restored.
  const again = await restorePrivateAccount(config, phrase, password, {
    current: restored.session,
    files: [foreign, good.text],
    cost,
  });
  expect(again.skippedCopies.get(0)).toMatch(/another deployment/);
  expect(again.session.vault.sealWallet!.notes).toEqual([received(0xd5)]);
  // The file the person chose has to merge: it is refused with the reason.
  await freshDevice();
  await expect(
    restorePrivateAccount(config, phrase, password, {
      chosenFile: foreign,
      cost,
    }),
  ).rejects.toThrow(/another deployment/);
});

it("refuses a merge too large to save before it replaces anything of the open account (#377)", async () => {
  const { session, phrase } = await create();
  session.vault.sealWallet!.intents = orders(0xa000, 20);
  await saveVault(session);
  const { text } = await exportAccountFile(session);
  session.vault.sealWallet!.intents = orders(0xc000, 20);
  await saveVault(session);
  const open = session.vault;
  const epoch = session.accountEpoch;
  await expect(
    restorePrivateAccount(config, phrase, password, {
      current: session,
      files: [text],
      cost,
    }),
  ).rejects.toBeInstanceOf(VaultSizeError);
  expect(session.vault).toBe(open);
  expect(session.accountEpoch).toBe(epoch);
}, 60_000);

it("keeps a registry entry a restore adds while another change of the registry is writing (#383)", async () => {
  const address = "0x" + "ab".repeat(20);
  const key = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(32).fill(7),
    "AES-GCM",
    false,
    ["encrypt", "decrypt"],
  );
  const entry = (chain: number, pool: string, note: number) => {
    const state = emptyPositionWalletState(BigInt(chain), pool);
    state.notes = [received(note)];
    return { chainId: String(chain), pool, state };
  };
  const sepolia = entry(11155111, "0x" + "a1".repeat(20), 0x11);
  const mainnet = entry(1, "0x" + "b2".repeat(20), 0x22);
  await retainRegistryEntries(address, key, [sepolia, mainnet]);
  // A tab drops the entry its vault took in; its write waits a moment.
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let first = true;
  hooks.write = async () => {
    if (!first) return;
    first = false;
    await released;
  };
  const drop = dropRegistryEntries(address, key, [
    poolKey(sepolia.chainId, sepolia.pool),
  ]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  // Meanwhile a restore keeps a newer copy of the other network, with a note just received.
  const newer = entry(1, "0x" + "b2".repeat(20), 0x33);
  const retain = retainRegistryEntries(address, key, [newer]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  release();
  await Promise.all([drop, retain]);
  const after = await registryEntries(address, key);
  expect(after.map((p) => p.chainId)).toEqual(["1"]);
  expect(after[0].state.notes.map((n) => n.cm).sort()).toEqual([
    h32(0x22),
    h32(0x33),
  ]);
});
