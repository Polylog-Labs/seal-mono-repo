import {
  appendedSnapshot,
  type PoolEvent,
  type PoolHistoryChunk,
  type PoolHistorySnapshot,
  type PoolHistoryStore,
} from "@seal-pool/sdk/stark";

/**
 * The hash-based pool's public history on this device (`PoolHistory`'s store): the decoded logs of
 * each pool, so a reload asks the RPC only for newer blocks. Every proof carries the whole leaf set
 * as its witness, so this is the leaf cache too. It is public and the same for every account of the
 * pool: nothing here says which notes are this device's, and it is never part of an account
 * document or backup.
 *
 * Version 2 keeps each pool's checkpoint (`heads`) apart from its logs, which sit in chunks of at
 * most `CHUNK_LOGS` (`chunks`): a sync appends its new logs to the last chunk or a new one, and
 * never reads or rewrites the rest. Version 1 kept one snapshot per pool (`snapshots`); it is read
 * once (`readLegacySnapshot`) and replaced by chunks on the next write. A page of version 1 cannot
 * open version 2 and keeps its history for itself until reloaded.
 */
const DATABASE = "seal-hash-pool-history";
const VERSION = 2;
/** Version 1: one `PoolHistorySnapshot` per pool. */
const SNAPSHOTS = "snapshots";
/** A pool's checkpoint (`Head`). */
const HEADS = "heads";
/** A pool's logs, `[pool key, chunk number]` → `PoolEvent[]`. */
const CHUNKS = "chunks";
/** Logs per chunk: about 2 MB. */
export const CHUNK_LOGS = 5_000;

/** What version 2 keeps per pool beside its chunks. */
interface Head extends Omit<PoolHistorySnapshot, "logs"> {
  /** The number of chunks: the next one's number. */
  chunks: number;
  /** Logs in the last chunk. */
  last: number;
}

/** A version-1 snapshot, as main's writer kept it: the snapshot as it was, or nothing. */
export function readLegacySnapshot(
  value: unknown,
): PoolHistorySnapshot | undefined {
  const s = value as Partial<PoolHistorySnapshot> | null | undefined;
  if (
    !s ||
    typeof s !== "object" ||
    !Number.isSafeInteger(s.chainId) ||
    typeof s.pool !== "string" ||
    !Number.isSafeInteger(s.from) ||
    !Number.isSafeInteger(s.through) ||
    typeof s.hash !== "string" ||
    !Array.isArray(s.logs)
  )
    return undefined;
  return s as PoolHistorySnapshot;
}

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      // Version 1's snapshots stay until each pool's next write replaces them.
      if (!db.objectStoreNames.contains(SNAPSHOTS))
        db.createObjectStore(SNAPSHOTS);
      if (!db.objectStoreNames.contains(HEADS)) db.createObjectStore(HEADS);
      if (!db.objectStoreNames.contains(CHUNKS)) db.createObjectStore(CHUNKS);
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("Pool history is in use."));
  });
}

/** One transaction over every store; `action` returns what it resolves to once committed. */
async function run<T>(
  mode: IDBTransactionMode,
  action: (stores: {
    heads: IDBObjectStore;
    chunks: IDBObjectStore;
    snapshots: IDBObjectStore;
  }) => () => T,
): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction([HEADS, CHUNKS, SNAPSHOTS], mode);
      const result = action({
        heads: tx.objectStore(HEADS),
        chunks: tx.objectStore(CHUNKS),
        snapshots: tx.objectStore(SNAPSHOTS),
      });
      tx.oncomplete = () => resolve(result());
      tx.onabort = tx.onerror = () =>
        reject(tx.error ?? new Error("Pool history was not saved."));
    });
  } finally {
    db.close();
  }
}

const chunksOf = (key: string) =>
  IDBKeyRange.bound([key, 0], [key, Number.MAX_SAFE_INTEGER]);

/** The store of one pool's history, keyed by chain and pool. */
export function browserHistoryStore(
  chainId: number,
  pool: string,
): PoolHistoryStore {
  const key = `${chainId}:${pool.toLowerCase()}`;
  // A device without IndexedDB (a private window in some browsers), or one that failed to write,
  // keeps it for this page only.
  let memory: PoolHistorySnapshot | undefined;
  const available = typeof indexedDB !== "undefined";
  const remember = (snapshot: PoolHistorySnapshot | undefined) => {
    memory = snapshot;
  };
  return {
    async load() {
      if (!available) return memory;
      try {
        return await run("readonly", ({ heads, chunks, snapshots }) => {
          let head: Head | undefined;
          let logs: PoolEvent[][] = [];
          let legacy: unknown;
          const request = heads.get(key);
          request.onsuccess = () => {
            head = request.result as Head | undefined;
            if (head) {
              const all = chunks.getAll(chunksOf(key));
              all.onsuccess = () => (logs = all.result as PoolEvent[][]);
            } else {
              const old = snapshots.get(key);
              old.onsuccess = () => (legacy = old.result);
            }
          };
          return () => {
            if (!head) return readLegacySnapshot(legacy) ?? memory;
            return {
              ...(head.includesDeferred ? { includesDeferred: true } : {}),
              chainId: head.chainId,
              pool: head.pool,
              from: head.from,
              through: head.through,
              hash: head.hash,
              logs: logs.flat(),
            } satisfies PoolHistorySnapshot;
          };
        });
      } catch {
        return memory;
      }
    },
    async replace(snapshot) {
      if (!available) return remember(structuredClone(snapshot));
      const { logs, ...rest } = snapshot;
      const count = Math.ceil(logs.length / CHUNK_LOGS);
      try {
        await run("readwrite", ({ heads, chunks, snapshots }) => {
          chunks.delete(chunksOf(key));
          snapshots.delete(key);
          for (let i = 0; i < count; i++)
            chunks.put(logs.slice(i * CHUNK_LOGS, (i + 1) * CHUNK_LOGS), [
              key,
              i,
            ]);
          const head: Head = {
            ...rest,
            chunks: count,
            last: count ? logs.length - (count - 1) * CHUNK_LOGS : 0,
          };
          heads.put(head, key);
          return () => undefined;
        });
        remember(undefined);
      } catch {
        remember(structuredClone(snapshot));
      }
    },
    async append(chunk: PoolHistoryChunk) {
      if (!available || memory) {
        const next = appendedSnapshot(memory, structuredClone(chunk));
        if (next) remember(next);
        return !!next;
      }
      try {
        return await run("readwrite", ({ heads, chunks }) => {
          let appended = false;
          const request = heads.get(key);
          request.onsuccess = () => {
            const head = request.result as Head | undefined;
            if (!head || head.through < chunk.from - 1) return;
            appended = true;
            if (head.through >= chunk.through) return;
            const logs = chunk.logs.filter((log) => log.block > head.through);
            const next: Head = {
              ...head,
              through: chunk.through,
              hash: chunk.hash,
            };
            if (!logs.length) heads.put(next, key);
            else if (head.chunks && head.last + logs.length <= CHUNK_LOGS) {
              // The last chunk has room: it alone is read and written again.
              const lastKey = [key, head.chunks - 1];
              const last = chunks.get(lastKey);
              last.onsuccess = () => {
                chunks.put([...(last.result as PoolEvent[]), ...logs], lastKey);
                heads.put({ ...next, last: head.last + logs.length }, key);
              };
            } else {
              chunks.put(logs, [key, head.chunks]);
              heads.put(
                { ...next, chunks: head.chunks + 1, last: logs.length },
                key,
              );
            }
          };
          return () => appended;
        });
      } catch {
        return false;
      }
    },
    async clear() {
      memory = undefined;
      if (!available) return;
      await run("readwrite", ({ heads, chunks, snapshots }) => {
        heads.delete(key);
        chunks.delete(chunksOf(key));
        snapshots.delete(key);
        return () => undefined;
      }).catch(() => undefined);
    },
  };
}
