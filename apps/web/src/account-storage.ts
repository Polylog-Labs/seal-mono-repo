import { appShell } from "./platform/shell";
import { en } from "../../shared/i18n/core";

/** Encrypted account payloads live in transactional browser storage, not Web Storage. */
const DATABASE = "seal-accounts";
const CONTENTS = "encrypted";
const INDEX = "accounts";
const MARKER = "seal-account-location";
let known = new Set<string>();
// Account-history contexts authenticate existing immutable revision hashes.
// Storage locations are independent and have no protocol-version suffix.
export const accountDataKey = (context: string) =>
  context
    .replace(/^seal:account:v1:/, "seal:account:")
    .replace(/^seal:account-bundles:v1:/, "seal:account-bundles:");
// Deployment vaults and private-account access records are listed without
// reading their contents; everything else is read on demand by name.
const isAccount = (key: string) =>
  /^seal:account:v1:\d+:/.test(key) ||
  /^seal:account-access:0x[\da-f]{40}$/.test(key);

export const ACCOUNT_MISSING = en(
  "This account’s data is missing on this device. Restore it with your 24 recovery words, and your account file if you have one.",
);
export class AccountStorageError extends Error {
  constructor(cause?: unknown) {
    super(
      appShell
        ? en(
            "Couldn’t save the account. Keep SEAL open, save an account file and free up space on this device. Try again before closing the app.",
          )
        : en(
            "Could not save the encrypted account on this device. Keep this tab open and download your account file. Free device disk space, then retry; do not clear SEAL browser data.",
          ),
      { cause },
    );
    this.name = "AccountStorageError";
  }
}
/**
 * A save refused because the record changed since this session last read or wrote it: another
 * tab took the account over. The session locks; opening it again reads and merges the newer copy.
 */
export class AccountChangedError extends Error {
  constructor() {
    super(en("This account is now open in another tab."));
    this.name = "AccountChangedError";
  }
}
async function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      settled = true;
      reject(new AccountStorageError());
    }, 10000);
    try {
      const request = indexedDB.open(DATABASE, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore(CONTENTS);
        request.result.createObjectStore(INDEX);
      };
      request.onsuccess = () => {
        clearTimeout(timer);
        if (settled) return request.result.close();
        settled = true;
        request.result.onversionchange = () => request.result.close();
        resolve(request.result);
      };
      request.onerror = () => {
        clearTimeout(timer);
        settled = true;
        reject(new AccountStorageError(request.error));
      };
      request.onblocked = () => {
        clearTimeout(timer);
        settled = true;
        reject(new AccountStorageError());
      };
    } catch (error) {
      clearTimeout(timer);
      reject(new AccountStorageError(error));
    }
  });
}
async function access<T>(
  mode: IDBTransactionMode,
  action: (
    tx: IDBTransaction,
    abort: (error: unknown) => void,
  ) => IDBRequest<T>,
  guard: () => void = () => {},
): Promise<T> {
  const db = await database();
  try {
    guard();
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction([CONTENTS, INDEX], mode, {
        durability: "strict",
      });
      let failure: unknown;
      const abort = (error: unknown) => {
        if (failure !== undefined) return;
        failure = error;
        try {
          tx.abort();
        } catch {
          // Already committing: it lands. Its own outcome answers, never a failure reported
          // for a write that then commits.
          failure = undefined;
        }
      };
      const timer = setTimeout(() => abort(new AccountStorageError()), 10000);
      const finish = (fn: () => void) => {
        clearTimeout(timer);
        fn();
      };
      tx.onabort = tx.onerror = () =>
        finish(() => reject(failure || new AccountStorageError(tx.error)));
      try {
        const request = action(tx, abort);
        request.onsuccess = () => {
          try {
            guard();
          } catch (error) {
            abort(error);
          }
        };
        tx.oncomplete = () => finish(() => resolve(request.result));
      } catch (error) {
        abort(error);
      }
    });
  } finally {
    db.close();
  }
}

/** Load only public identifiers; account ciphertext is read on demand. */
export async function initializeAccountStorage() {
  const contexts = await access<string[]>("readonly", (tx) =>
    tx.objectStore(INDEX).getAll(),
  );
  known = new Set(contexts);
}
export function accountStorageKeys(): string[] {
  const keys = new Set(known);
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && isAccount(key)) keys.add(key);
    }
  } catch {
    /* IndexedDB identifiers remain available if Web Storage is full/disabled. */
  }
  return [...keys];
}
export async function readAccountStorage(
  context: string,
): Promise<string | null> {
  const stored = await access<string | undefined>("readonly", (tx) =>
    tx.objectStore(CONTENTS).get(accountDataKey(context)),
  );
  if (stored !== undefined) {
    if (isAccount(context)) known.add(context);
    return stored;
  }
  // A location marker without its database entry means the database was cleared:
  // never treat that as a new, empty account.
  let marker: unknown;
  try {
    marker = JSON.parse(localStorage.getItem(context) ?? "null");
  } catch {
    marker = null;
  }
  if ((marker as { format?: unknown } | null)?.format === MARKER)
    throw new Error(ACCOUNT_MISSING);
  return null;
}
/**
 * Before a restore or a new account: drops the location markers of account `id` that name no
 * database entry, so what the browser lost counts as never saved. A database that can't be read
 * throws, so a good copy is never taken for a lost one.
 */
export async function forgetLostStorage(id: string) {
  const stored = new Set(
    await access<IDBValidKey[]>("readonly", (tx) =>
      tx.objectStore(CONTENTS).getAllKeys(),
    ),
  );
  removeMarkers((key) => key.includes(id) && !stored.has(accountDataKey(key)));
}
function removeMarkers(match: (key: string) => boolean) {
  try {
    const markers: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !match(key)) continue;
      try {
        if (JSON.parse(localStorage.getItem(key) ?? "null")?.format === MARKER)
          markers.push(key);
      } catch {
        /* Not a marker. */
      }
    }
    for (const key of markers) localStorage.removeItem(key);
  } catch {
    /* Without Web Storage there are no markers. */
  }
}
/**
 * Deletes, in one transaction, every saved entry whose name `match` accepts, with its location
 * marker: all of it goes, or none of it does.
 */
export async function deleteAccountStorage(match: (key: string) => boolean) {
  const db = await database();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([CONTENTS, INDEX], "readwrite", {
        durability: "strict",
      });
      tx.oncomplete = () => resolve();
      tx.onabort = tx.onerror = () => reject(new AccountStorageError(tx.error));
      for (const name of [CONTENTS, INDEX]) {
        const store = tx.objectStore(name);
        const keys = store.getAllKeys();
        keys.onsuccess = () => {
          for (const key of keys.result)
            if (typeof key === "string" && match(key)) store.delete(key);
        };
      }
    });
  } finally {
    db.close();
  }
  known = new Set([...known].filter((key) => !match(key)));
  removeMarkers(match);
}
/**
 * Where an account record's sequence number is kept: how many times a session has written it.
 * A record saved before there were sequence numbers has none, and counts as 0. A number that
 * isn't one is damaged (null): no save matches it, and the next open replaces it.
 */
const sequenceKey = (context: string) =>
  `seal:account-sequence:${accountDataKey(context)}`;
function storedSequence(value: unknown) {
  if (value === undefined) return 0;
  return Number.isSafeInteger(value) && (value as number) >= 0
    ? (value as number)
    : null;
}

/** The sequence number of the record at `context`: 0 if it was never written with one. */
export async function readAccountSequence(context: string) {
  return storedSequence(
    await access<unknown>("readonly", (tx) =>
      tx.objectStore(CONTENTS).get(sequenceKey(context)),
    ),
  );
}

/** The record at `context` and its sequence number, read together. */
export async function readAccountRecord(context: string) {
  let value: unknown;
  const sequence = await access<unknown>("readonly", (tx) => {
    const contents = tx.objectStore(CONTENTS);
    const read = contents.get(accountDataKey(context));
    read.onsuccess = () => (value = read.result);
    return contents.get(sequenceKey(context));
  });
  return { value, sequence: storedSequence(sequence) };
}

/**
 * Moves the record's sequence number on from `sequence` without changing the record: a session
 * that has just read it claims it, so a save from a session that read it earlier is refused.
 * Returns the new number; `AccountChangedError` if the number isn't `sequence` any more. A
 * damaged number restarts at the clock's milliseconds, above any count a session could hold.
 */
export async function claimAccountSequence(
  context: string,
  sequence: number | null,
) {
  const key = sequenceKey(context);
  const next = sequence === null ? Date.now() : sequence + 1;
  await access("readwrite", (tx, abort) => {
    const contents = tx.objectStore(CONTENTS);
    const read = contents.get(key);
    read.onsuccess = () => {
      if (storedSequence(read.result) !== sequence)
        abort(new AccountChangedError());
    };
    return contents.put(next, key);
  });
  return next;
}

/**
 * Saves `encrypted` at `context`. With `sequence`, the save is a compare-and-swap: in the same
 * transaction it reads the record's sequence number and writes only if that is still `sequence`,
 * moving it to `sequence + 1`, which it returns. Otherwise nothing is written and it throws
 * `AccountChangedError`.
 */
export async function writeAccountStorage(
  context: string,
  encrypted: string,
  guard: () => void = () => {},
  { sequence }: { sequence?: number } = {},
) {
  await access(
    "readwrite",
    (tx, abort) => {
      const contents = tx.objectStore(CONTENTS);
      const index = tx.objectStore(INDEX);
      if (sequence !== undefined) {
        const key = sequenceKey(context);
        const read = contents.get(key);
        read.onsuccess = () => {
          try {
            guard();
            if (storedSequence(read.result) !== sequence)
              throw new AccountChangedError();
          } catch (error) {
            abort(error);
          }
        };
        contents.put(sequence + 1, key);
      }
      if (isAccount(context)) index.put(context, accountDataKey(context));
      return contents.put(encrypted, accountDataKey(context));
    },
    guard,
  );
  if (isAccount(context)) known.add(context);
  // Publish the small location marker only after the durable commit, so a cleared
  // database is never mistaken for a new account. Optional metadata cannot undo a
  // committed save.
  try {
    localStorage.setItem(
      context,
      JSON.stringify({ format: MARKER, key: accountDataKey(context) }),
    );
  } catch {
    /* Opening and discovery also work directly from IndexedDB. */
  }
  return sequence === undefined ? undefined : sequence + 1;
}
