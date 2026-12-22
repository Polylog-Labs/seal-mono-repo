// main's `seal-history-store.ts` as of 21e146915, kept verbatim (but for this note) so the tests
// can write pool history exactly as the wallets live on Sepolia did, and check that this build
// reads it (seal-history-store.test.ts). Not used by the app.
import type {
  PoolHistorySnapshot,
  PoolHistoryStore,
} from "@seal-pool/sdk/stark";

/**
 * The hash-based pool's public history on this device (`PoolHistory`'s store): one snapshot of
 * decoded logs per pool, so a reload asks the RPC only for newer blocks. Every proof carries the
 * whole leaf set as its witness, so this is the leaf cache too. It is public and the same for every
 * account of the pool: nothing here says which notes are this device's, and it is never part of an
 * account document or backup.
 */
const DATABASE = "seal-hash-pool-history";
const SNAPSHOTS = "snapshots";

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(SNAPSHOTS);
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("Pool history is in use."));
  });
}

async function run<T>(
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest | undefined,
): Promise<T | undefined> {
  const db = await open();
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const tx = db.transaction(SNAPSHOTS, mode);
      const request = action(tx.objectStore(SNAPSHOTS));
      tx.oncomplete = () => resolve(request?.result as T | undefined);
      tx.onabort = tx.onerror = () =>
        reject(tx.error ?? new Error("Pool history was not saved."));
    });
  } finally {
    db.close();
  }
}

/** The store of one pool's history, keyed by chain and pool. */
export function browserHistoryStore(
  chainId: number,
  pool: string,
): PoolHistoryStore {
  const key = `${chainId}:${pool.toLowerCase()}`;
  // A device without IndexedDB (a private window in some browsers) keeps it for this page only.
  let memory: PoolHistorySnapshot | undefined;
  const available = typeof indexedDB !== "undefined";
  return {
    async load() {
      if (!available) return memory && structuredClone(memory);
      try {
        return await run<PoolHistorySnapshot>("readonly", (store) =>
          store.get(key),
        );
      } catch {
        return memory && structuredClone(memory);
      }
    },
    async replace(snapshot) {
      memory = structuredClone(snapshot);
      if (!available) return;
      await run("readwrite", (store) => store.put(snapshot, key)).catch(
        () => undefined,
      );
    },
    async clear() {
      memory = undefined;
      if (!available) return;
      await run("readwrite", (store) => store.delete(key)).catch(
        () => undefined,
      );
    },
  };
}
