import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Restores and password changes run Argon2: under a loaded machine they take longer than the default.
vi.setConfig({ testTimeout: 60_000 });
import { IDBFactory } from "fake-indexeddb";
import { KDF_LIMITS } from "./account-file";
import {
  initializeAccountStorage,
  readAccountStorage,
  writeAccountStorage,
} from "./account-storage";
import {
  changePassword,
  checkPassword,
  exportAccountFile,
  finishNewAccount,
  listPrivateAccounts,
  prepareNewAccount,
  readAccessRecord,
  renamePrivateAccount,
  restorePrivateAccount,
  unlockPrivateAccount,
} from "./private-account";
import {
  accountLockReleased,
  breakAccountLock,
  decryptVault,
  onAccountLockLost,
  saveVault,
} from "./storage";
import type { Config, Session } from "./types";

/** Hooks into the slow steps, so a test can stop one tab in the middle of them. */
const hooks = vi.hoisted(() => ({
  beforeDerive: undefined as
    | undefined
    | ((password: string) => Promise<void> | void),
  beforeWrite: undefined as
    | undefined
    | ((context: string) => Promise<void> | void),
  afterWrite: undefined as undefined | ((context: string) => void),
}));
vi.mock("./account-kdf", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./account-kdf")>();
  return {
    ...actual,
    deriveWrappingKey: async (
      ...args: Parameters<typeof actual.deriveWrappingKey>
    ) => {
      await hooks.beforeDerive?.(args[0]);
      return actual.deriveWrappingKey(...args);
    },
  };
});
vi.mock("./account-storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./account-storage")>();
  return {
    ...actual,
    writeAccountStorage: async (
      ...args: Parameters<typeof actual.writeAccountStorage>
    ) => {
      await hooks.beforeWrite?.(args[0]);
      const result = await actual.writeAccountStorage(...args);
      hooks.afterWrite?.(args[0]);
      return result;
    },
  };
});

const config = {
  version: 1,
  chainId: 11155111,
  pool: "0x0000000000000000000000000000000000000031",
  deploymentId: "account-record-races",
} as Config;
const cost = { memoryKiB: KDF_LIMITS.minMemoryKiB, passes: 1 };
const password = "maple orbit kettle violin harbor canyon";
const newPassword = "a brand new device password";
const sessions: Session[] = [];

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
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

/**
 * Web Locks as two tabs of one browser see them. A steal hands the lock over at once and, like a
 * tab the browser froze, the old holder is not told before its next write.
 */
let queued: (name: string) => void = () => {};
function locks() {
  const held = new Map<string, Promise<unknown>>();
  return {
    query: async () => ({
      held: [...held.keys()].map((name) => ({ name, mode: "exclusive" })),
      pending: [],
    }),
    request: (
      name: string,
      options: LockOptions | LockGrantedCallback<unknown>,
      callback?: LockGrantedCallback<unknown>,
    ) => {
      const action = typeof options === "function" ? options : callback!;
      const opts = typeof options === "object" ? options : {};
      if (opts.ifAvailable && held.has(name))
        return Promise.resolve(action(null));
      if (held.has(name) && !opts.steal) queued(name);
      const waitFor = opts.steal ? undefined : held.get(name);
      const granted = new Promise<void>((resolve, reject) => {
        void (waitFor || Promise.resolve())
          .catch(() => {})
          .then(() => {
            if (opts.signal?.aborted) reject(opts.signal.reason);
            else resolve();
          });
        opts.signal?.addEventListener("abort", () =>
          reject(opts.signal!.reason),
        );
      });
      const result = granted.then(() => action({ name, mode: "exclusive" }));
      held.set(name, result);
      void result
        .finally(() => {
          if (held.get(name) === result) held.delete(name);
        })
        .catch(() => {});
      return result;
    },
  };
}

beforeEach(async () => {
  hooks.beforeDerive = hooks.beforeWrite = hooks.afterWrite = undefined;
  queued = () => {};
  vi.stubGlobal("navigator", { locks: locks() });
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
  vi.restoreAllMocks();
  hooks.beforeDerive = hooks.beforeWrite = hooks.afterWrite = undefined;
  for (const session of sessions.splice(0)) {
    session.releaseLock?.();
    await accountLockReleased(session.storageKey);
  }
  vi.unstubAllGlobals();
});

async function create(phrase?: string) {
  const account = await prepareNewAccount(config, password, { cost, phrase });
  const session = await finishNewAccount(account);
  sessions.push(session);
  return { id: account.id, phrase: account.phrase, session };
}
async function lock(session: Session) {
  sessions.splice(sessions.indexOf(session), 1);
  session.releaseLock?.();
  await accountLockReleased(session.storageKey);
}
/** Opens with the device password, then locks again. */
async function opens(id: string) {
  const { session, vaultKey } = await unlockPrivateAccount(config, id, {
    password,
  });
  vaultKey.fill(0);
  expect(session.vault.access?.id).toBe(id);
  await lock(session);
}
/** Raw IndexedDB access, below the app's storage code. */
function putRaw(key: string, value: unknown) {
  return new Promise<void>((resolve, reject) => {
    const open = indexedDB.open("seal-accounts");
    open.onsuccess = () => {
      const tx = open.result.transaction("encrypted", "readwrite");
      tx.objectStore("encrypted").put(value, key);
      tx.oncomplete = () => {
        open.result.close();
        resolve();
      };
      tx.onerror = () => reject(tx.error);
    };
  });
}
const DAMAGED = [
  "{not json",
  JSON.stringify({ format: "seal-account-access", version: 3 }),
];

it("a rename during a password change's slow key derivation keeps both", async () => {
  const { id, session } = await create();
  const derive = deferred();
  const deriving = deferred();
  hooks.beforeDerive = async (typed) => {
    if (typed !== newPassword) return;
    deriving.resolve();
    await derive.promise;
  };
  const change = changePassword(session, { password }, newPassword, { cost });
  await deriving.promise;
  await renamePrivateAccount(id, "Savings");
  derive.resolve();
  await change;

  const record = (await readAccessRecord(id))!;
  expect(record.name).toBe("Savings");
  expect(await checkPassword(id, newPassword)).toBe(true);
  expect(await checkPassword(id, password)).toBe(false);
});

it("a password change that lands between a rename's read and write keeps the new password", async () => {
  const { id, session } = await create();
  const write = deferred();
  const writing = deferred();
  const access = `seal:account-access:${id}`;
  let armed = true;
  hooks.beforeWrite = async (context) => {
    if (context !== access || !armed) return;
    armed = false;
    writing.resolve();
    await write.promise;
  };
  // The rename has read the record and is about to write it back.
  const rename = renamePrivateAccount(id, "Savings");
  await writing.promise;
  const waiting = new Promise<void>((resolve) => {
    queued = (name) => {
      if (name === access) resolve();
    };
  });
  const change = changePassword(session, { password }, newPassword, { cost });
  // Unguarded, the change commits now; under the record's lock it waits for the rename.
  await Promise.race([change, waiting]);
  write.resolve();
  await rename;
  await change;

  const record = (await readAccessRecord(id))!;
  expect(record.name).toBe("Savings");
  expect(await checkPassword(id, newPassword)).toBe(true);
  expect(await checkPassword(id, password)).toBe(false);
});

it("a frozen tab's late save is refused after another tab took the account over", async () => {
  const { id, session: frozen } = await create();
  const lost: Session[] = [];
  const stop = onAccountLockLost((session) => lost.push(session));
  try {
    // "Open in this tab": the frozen tab holds the lock and never answers.
    await breakAccountLock(frozen.storageKey);
    const { session: current, vaultKey } = await unlockPrivateAccount(
      config,
      id,
      { password },
    );
    vaultKey.fill(0);
    sessions.push(current);
    current.vault.recoveryVerifiedAt = 222;
    await saveVault(current);

    // The frozen tab resumes and saves what it held before.
    frozen.vault.recoveryVerifiedAt = 111;
    await expect(saveVault(frozen)).rejects.toMatchObject({
      name: "AccountChangedError",
    });
    expect(frozen.locked).toBe(true);
    expect(lost).toEqual([frozen]);

    const stored = async () =>
      (
        await decryptVault(
          (await readAccountStorage(current.storageKey))!,
          current.encryptionKey,
        )
      ).recoveryVerifiedAt;
    expect(await stored()).toBe(222);
    // The tab that took over keeps saving.
    current.vault.recoveryVerifiedAt = 333;
    await saveVault(current);
    expect(await stored()).toBe(333);
    expect(current.locked).toBe(false);
  } finally {
    stop();
  }
});

it("refuses a write whose sequence is not the stored one, in the same transaction", async () => {
  const context = `seal:account:v1:1:test:0x${"33".repeat(20)}`;
  // A record saved before sequence numbers counts as sequence 0.
  await writeAccountStorage(context, "saved by an earlier version");
  expect(
    await writeAccountStorage(context, "first", undefined, { sequence: 0 }),
  ).toBe(1);
  expect(
    await writeAccountStorage(context, "second", undefined, { sequence: 1 }),
  ).toBe(2);
  await expect(
    writeAccountStorage(context, "stale", undefined, { sequence: 1 }),
  ).rejects.toMatchObject({ name: "AccountChangedError" });
  expect(await readAccountStorage(context)).toBe("second");
});

for (const damage of DAMAGED)
  it(`restore replaces a damaged access record (${damage.slice(0, 12)}), from the words or a file`, async () => {
    const { id, phrase, session } = await create();
    const { text } = await exportAccountFile(session);
    await lock(session);
    const access = `seal:account-access:${id}`;
    for (const files of [{}, { chosenFile: text }]) {
      await writeAccountStorage(access, damage);
      expect(await listPrivateAccounts()).toEqual([]);
      const restored = await restorePrivateAccount(config, phrase, password, {
        ...files,
        cost,
      });
      restored.vaultKey.fill(0);
      await lock(restored.session);
      expect((await readAccessRecord(id))!.id).toBe(id);
      await opens(id);
    }
    // Creating the account again from its words replaces it too.
    await writeAccountStorage(access, damage);
    const again = await create(phrase);
    await lock(again.session);
    await opens(id);
    // A rename still refuses to write over what it can't read.
    await writeAccountStorage(access, damage);
    await expect(renamePrivateAccount(id, "Savings")).rejects.toThrow();
  });

it("a save that reported a failure but committed is this session's own: the next save goes on", async () => {
  const { session } = await create();
  hooks.afterWrite = (context) => {
    if (context !== session.storageKey) return;
    hooks.afterWrite = undefined;
    throw new Error("The transaction timed out");
  };
  session.vault.recoveryVerifiedAt = 111;
  await expect(saveVault(session)).rejects.toThrow("timed out");
  session.vault.recoveryVerifiedAt = 222;
  await saveVault(session);
  expect(session.locked).toBe(false);
  const stored = await decryptVault(
    (await readAccountStorage(session.storageKey))!,
    session.encryptionKey,
  );
  expect(stored.recoveryVerifiedAt).toBe(222);
});

it("an account opens over a damaged sequence number, and a session that held the old one is refused", async () => {
  const { id, session } = await create();
  await breakAccountLock(session.storageKey);
  const key = `seal:account-sequence:seal:account:${config.chainId}:${config.deploymentId}:${id}`;
  await putRaw(key, "damaged");
  await opens(id);
  await expect(saveVault(session)).rejects.toMatchObject({
    name: "AccountChangedError",
  });
});

it("a frozen tab holding an access record's lock times out a rename with a clear error", async () => {
  const { id } = await create();
  // The frozen tab takes the lock and never lets go.
  void navigator.locks.request(
    `seal:account-access:${id}`,
    () => new Promise(() => {}),
  );
  const controller = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
  const rename = renamePrivateAccount(id, "Savings");
  controller.abort(new DOMException("Timed out", "TimeoutError"));
  await expect(rename).rejects.toThrow("Close other SEAL tabs");
});
