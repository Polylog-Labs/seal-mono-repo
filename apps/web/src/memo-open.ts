import { openNoteMemo, type MemoNote } from "@seal-pool/sdk/stark";

/** A batch of memos opens in well under this; past it the page opens them itself. */
const BATCH_TIMEOUT_MS = 60_000;

let worker: Worker | undefined;
let broken = false;
let nextId = 0;
const waiting = new Map<
  number,
  { resolve(notes: (MemoNote | undefined)[]): void; reject(error: Error): void }
>();

class WorkerUnavailable extends Error {}

function memoWorker(): Worker {
  if (worker) return worker;
  const started = new Worker(
    new URL("./memo-open.worker.ts", import.meta.url),
    {
      type: "module",
    },
  );
  const fail = () => {
    broken = true;
    started.terminate();
    worker = undefined;
    for (const { reject } of waiting.values()) reject(new WorkerUnavailable());
    waiting.clear();
  };
  started.onmessage = ({ data }) => {
    const call = waiting.get(data?.id);
    if (!call) return;
    waiting.delete(data.id);
    if (Array.isArray(data.notes)) call.resolve(data.notes);
    else call.reject(new Error(String(data?.error ?? "Memo worker failed")));
  };
  started.onmessageerror = fail;
  started.onerror = (event) => {
    event.preventDefault();
    fail();
  };
  worker = started;
  return started;
}

function inPage(
  viewing: { publicKey: Uint8Array; secretKey: Uint8Array },
  chainId: bigint,
  pool: string,
  memos: readonly string[],
) {
  return memos.map((memo) => openNoteMemo(viewing, chainId, pool, memo));
}

/**
 * The notes `memos` carry to `viewing` (`PositionWalletOptions.openMemos`), opened in a worker so
 * a restore that tries every memo of the pool keeps the page responsive. Where no worker runs (unit
 * tests, a browser that refuses it), on the page.
 */
export async function openMemosOffThread(
  viewing: { publicKey: Uint8Array; secretKey: Uint8Array },
  chainId: bigint,
  pool: string,
  memos: readonly string[],
): Promise<(MemoNote | undefined)[]> {
  if (typeof Worker === "undefined" || broken)
    return inPage(viewing, chainId, pool, memos);
  let target: Worker;
  try {
    target = memoWorker();
  } catch {
    broken = true;
    return inPage(viewing, chainId, pool, memos);
  }
  const id = nextId++;
  try {
    return await new Promise<(MemoNote | undefined)[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        waiting.delete(id);
        // A worker this slow is stuck: the page opens memos itself from now on.
        broken = true;
        worker?.terminate();
        worker = undefined;
        reject(new WorkerUnavailable());
      }, BATCH_TIMEOUT_MS);
      waiting.set(id, {
        resolve: (notes) => {
          clearTimeout(timer);
          resolve(notes);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      target.postMessage({
        id,
        publicKey: viewing.publicKey.slice(),
        secretKey: viewing.secretKey.slice(),
        chainId: chainId.toString(),
        pool,
        memos: [...memos],
      });
    });
  } catch {
    // The worker failed this batch: the page opens it, with the same result.
    return inPage(viewing, chainId, pool, memos);
  }
}
