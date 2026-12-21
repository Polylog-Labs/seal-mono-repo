import { afterEach, expect, it, vi } from "vitest";
import {
  accountDataKey,
  accountStorageKeys,
  forgetLostStorage,
  initializeAccountStorage,
  readAccountStorage,
  writeAccountStorage,
} from "./account-storage";
const context = "seal:account:v1:11155111:test:0x" + "11".repeat(20);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
it("commits data larger than Web Storage quota and discovers it after metadata writes fail", async () => {
  vi.stubGlobal("localStorage", {
    getItem: () => null,
    setItem: () => {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    },
  });
  const ciphertext = "encrypted:" + "x".repeat(6_000_000);
  await writeAccountStorage(context, ciphertext);
  expect(await readAccountStorage(context)).toBe(ciphertext);
  await initializeAccountStorage();
  expect(accountStorageKeys()).toContain(context);
  expect(accountDataKey(context)).toBe(
    "seal:account:11155111:test:0x" + "11".repeat(20),
  );
});
it("preserves the committed ciphertext on transaction abort and publishes only committed writes", async () => {
  const local = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => local.get(key) ?? null,
    setItem: (key: string, value: string) => local.set(key, value),
  });
  expect(await readAccountStorage(context)).toBeNull();
  let checks = 0;
  await expect(
    writeAccountStorage(context, "uncommitted account", () => {
      if (++checks === 2) throw new Error("Account locked");
    }),
  ).rejects.toThrow("Account locked");
  expect(local.has(context)).toBe(false);
  expect(await readAccountStorage(context)).toBeNull();
  await writeAccountStorage(context, "committed account");
  expect(await readAccountStorage(context)).toBe("committed account");
  expect(JSON.parse(local.get(context)!).format).toBe("seal-account-location");
  await expect(
    writeAccountStorage(context, "rejected account", () => {
      throw new Error("Account locked");
    }),
  ).rejects.toThrow("Account locked");
  expect(await readAccountStorage(context)).toBe("committed account");
});
it("never treats a missing account database as a new empty account", async () => {
  vi.stubGlobal("localStorage", {
    getItem: () => JSON.stringify({ format: "seal-account-location" }),
  });
  await expect(readAccountStorage(context)).rejects.toThrow(
    "Restore it with your 24 recovery words",
  );
});
it("forgets only an account's lost entries, and nothing while the database can't be read", async () => {
  const local = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    get length() {
      return local.size;
    },
    key: (i: number) => [...local.keys()][i] ?? null,
    getItem: (key: string) => local.get(key) ?? null,
    setItem: (key: string, value: string) => void local.set(key, value),
    removeItem: (key: string) => void local.delete(key),
  });
  const id = "0x" + "11".repeat(20);
  await writeAccountStorage(context, "good account");
  const marker = local.get(context)!;
  const lost = `seal:account-access:${id}`;
  const another = `seal:account-access:0x${"22".repeat(20)}`;
  local.set(lost, marker);
  local.set(another, marker);
  const database = indexedDB;
  vi.stubGlobal("indexedDB", {
    open: () => {
      throw new DOMException("Try again", "UnknownError");
    },
  });
  await expect(forgetLostStorage(id)).rejects.toMatchObject({
    name: "AccountStorageError",
  });
  expect([...local.keys()]).toEqual([context, lost, another]);
  vi.stubGlobal("indexedDB", database);
  await forgetLostStorage(id);
  expect([...local.keys()]).toEqual([context, another]);
  expect(await readAccountStorage(context)).toBe("good account");
});

it("replaces the active encrypted copy without accumulating old snapshots", async () => {
  const local = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => local.get(key) ?? null,
    setItem: (key: string, value: string) => local.set(key, value),
  });
  for (let i = 0; i < 20; i++)
    await writeAccountStorage(context, `complete encrypted history ${i}`);
  expect(await readAccountStorage(context)).toBe(
    "complete encrypted history 19",
  );
  expect(local.size).toBe(1);
  const db = await new Promise<IDBDatabase>((resolve) => {
    const request = indexedDB.open("seal-accounts");
    request.onsuccess = () => resolve(request.result);
  });
  try {
    const count = await new Promise<number>((resolve) => {
      const request = db
        .transaction("encrypted")
        .objectStore("encrypted")
        .count();
      request.onsuccess = () => resolve(request.result);
    });
    expect(count).toBe(1);
  } finally {
    db.close();
  }
});

it("a transaction the timeout finds already committing reports its own outcome, not a failure", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    vi.stubGlobal("localStorage", { setItem: () => {} });
    const request = {} as IDBRequest;
    const tx = {
      objectStore: () => ({
        put: () => request,
        get: () => ({}),
        delete: () => request,
      }),
      // Committing: too late to abort.
      abort: () => {
        throw new DOMException("Committing", "InvalidStateError");
      },
    } as unknown as IDBTransaction;
    const db = { transaction: () => tx, close: () => {} };
    vi.stubGlobal("indexedDB", {
      open: () => {
        const open = { result: db } as unknown as IDBOpenDBRequest;
        queueMicrotask(() => open.onsuccess!({} as Event));
        return open;
      },
    });
    let settled: string | undefined;
    const write = writeAccountStorage(context, "committing").then(
      () => (settled = "committed"),
      () => (settled = "failed"),
    );
    await vi.advanceTimersByTimeAsync(10_000);
    expect(settled).toBeUndefined();
    tx.oncomplete!({} as Event);
    await write;
    expect(settled).toBe("committed");
  } finally {
    vi.useRealTimers();
  }
});
