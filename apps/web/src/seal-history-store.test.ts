import { readFileSync } from "node:fs";
import { Log, ZeroHash, type Provider } from "ethers";
import { describe, expect, it, vi } from "vitest";
import {
  PoolHistory,
  type PoolEvent,
  type PoolHistorySnapshot,
} from "@seal-pool/sdk/stark";
import { browserHistoryStore as mainHistoryStore } from "../test-support/seal-history-store-v1";
import { CHUNK_LOGS, browserHistoryStore } from "./seal-history-store";

// What main's wallet stored and found over a synthetic pool (seal-pool/packages/sdk/test/fixtures).
const fixture = JSON.parse(
  readFileSync(
    new URL(
      "../../../seal-pool/packages/sdk/test/fixtures/stark-sync-main.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as {
  chainId: string;
  pool: string;
  chain: {
    number: number;
    hash: string;
    timestamp: number;
    logs: {
      topics: string[];
      data: string;
      transactionHash: string;
      index: number;
    }[];
  }[];
  first: { head: number; snapshot: PoolHistorySnapshot };
  second: { head: number; snapshot: PoolHistorySnapshot };
};
const CHAIN = Number(fixture.chainId);

function chainTo(head: number): Provider {
  const provider = {} as Provider;
  const blocks = fixture.chain.filter((b) => b.number <= head);
  const logs = blocks.map((b) =>
    b.logs.map(
      (l) =>
        new Log(
          {
            ...l,
            address: fixture.pool,
            blockNumber: b.number,
            blockHash: ZeroHash,
            transactionIndex: 0,
            removed: false,
          },
          provider,
        ),
    ),
  );
  Object.assign(provider, {
    getBlock: async (tag: number | string) => {
      const b =
        tag === "latest"
          ? blocks.at(-1)
          : blocks[Number(tag) - blocks[0].number];
      return b
        ? { number: b.number, hash: b.hash, timestamp: b.timestamp }
        : null;
    },
    getLogs: async ({
      fromBlock,
      toBlock,
    }: {
      fromBlock: number;
      toBlock: number;
    }) =>
      logs
        .slice(
          Math.max(0, fromBlock - blocks[0].number),
          toBlock - blocks[0].number + 1,
        )
        .flat(),
  });
  return provider;
}

/** What each object store of the database holds now. */
function raw(): Promise<Record<string, unknown[]>> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("seal-hash-pool-history");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const names = [...db.objectStoreNames];
      const tx = db.transaction(names, "readonly");
      const out: Record<string, unknown[]> = {};
      for (const name of names) {
        const all = tx.objectStore(name).getAll();
        all.onsuccess = () => (out[name] = all.result);
      }
      tx.oncomplete = () => {
        db.close();
        resolve(out);
      };
    };
  });
}

const deposit = (block: number, leaf: number): PoolEvent => ({
  block,
  index: 0,
  tx: ZeroHash,
  event: "Deposit",
  positionId: ZeroHash,
  cm: `0x${leaf.toString(16).padStart(64, "0")}`,
  leaf,
  amount: "1",
  shares: "1",
  hint: ZeroHash,
});

describe("pool history on this device", () => {
  it("reads what main's store wrote, as it was", async () => {
    await mainHistoryStore(CHAIN, fixture.pool).replace(fixture.first.snapshot);
    expect(await browserHistoryStore(CHAIN, fixture.pool).load()).toEqual(
      fixture.first.snapshot,
    );
  });

  it("continues main's history to what main stored later, and moves it to chunks once", async () => {
    await mainHistoryStore(CHAIN, fixture.pool).replace(fixture.first.snapshot);
    const store = browserHistoryStore(CHAIN, fixture.pool);
    const history = (head: number) =>
      new PoolHistory({
        chainId: CHAIN,
        pool: fixture.pool,
        deploymentBlock: 1,
        provider: chainTo(head),
        store,
      });
    const view = await history(fixture.second.head).sync();
    expect(view.head.number).toBe(fixture.second.head);
    expect(await store.load()).toEqual(fixture.second.snapshot);
    const stored = await raw();
    expect(stored.snapshots).toEqual([]);
    expect(stored.heads).toHaveLength(1);
    // A later page reads it from chunks.
    expect(await browserHistoryStore(CHAIN, fixture.pool).load()).toEqual(
      fixture.second.snapshot,
    );
  });

  it("appends logs to chunks without rewriting the earlier ones", async () => {
    const store = browserHistoryStore(1, "0xAbc");
    const logs = Array.from({ length: CHUNK_LOGS + 10 }, (_, i) =>
      deposit(10 + Math.floor(i / 4), i),
    );
    const snapshot: PoolHistorySnapshot = {
      includesDeferred: true,
      chainId: 1,
      pool: "0xabc",
      from: 10,
      through: logs.at(-1)!.block,
      hash: ZeroHash,
      logs,
    };
    await store.replace(snapshot);
    expect((await raw()).chunks).toHaveLength(2);
    const put = vi.spyOn(IDBObjectStore.prototype, "put");
    let { through, hash } = snapshot;
    let leaf = logs.length;
    const all = [...logs];
    for (let round = 0; round < 3; round++) {
      const added = Array.from({ length: CHUNK_LOGS / 2 }, () =>
        deposit(through + 1 + Math.floor((leaf - all.length) / 8), leaf++),
      );
      const chunk = {
        from: through + 1,
        through: added.at(-1)!.block + 2,
        hash: `0x${round + 1}`.padEnd(66, "0"),
        previous: hash,
        logs: added,
      };
      expect(await store.append!(chunk)).toBe(true);
      all.push(...added);
      ({ through, hash } = chunk);
    }
    // Blocks it holds already are left as they are.
    expect(
      await store.append!({
        from: 10,
        through,
        hash,
        previous: ZeroHash,
        logs: all,
      }),
    ).toBe(true);
    // A chunk after a gap, over some blocks it holds or on another fork is refused: the caller
    // writes the whole history.
    for (const [from, previous] of [
      [through + 2, hash],
      [through, hash],
      [through + 1, ZeroHash],
    ] as const)
      expect(
        await store.append!({
          from,
          through: through + 3,
          hash: ZeroHash,
          previous,
          logs: [],
        }),
      ).toBe(false);
    // Only the last chunk and the ones after it were written.
    const written = put.mock.calls
      .map(([, key]) => key)
      .filter((key): key is [string, number] => Array.isArray(key));
    expect(written.length).toBeGreaterThan(0);
    expect(written.every(([, n]) => n >= 1)).toBe(true);
    put.mockRestore();
    const loaded = await store.load();
    expect(loaded?.logs).toEqual(all);
    expect(loaded?.through).toBe(through);
    expect(loaded?.hash).toBe("0x3".padEnd(66, "0"));
    const chunks = (await raw()).chunks as PoolEvent[][];
    expect(chunks.every((c) => c.length <= CHUNK_LOGS)).toBe(true);
    expect(chunks.flat()).toEqual(all);
    // Other pools are apart; clear drops only this one.
    await browserHistoryStore(1, "0xdef").replace({
      ...snapshot,
      pool: "0xdef",
    });
    await store.clear();
    expect(await store.load()).toBeUndefined();
    expect((await browserHistoryStore(1, "0xdef").load())?.logs).toHaveLength(
      logs.length,
    );
  });

  it("keeps the history for this page where IndexedDB is missing", async () => {
    vi.stubGlobal("indexedDB", undefined);
    const store = browserHistoryStore(1, "0xabc");
    const snapshot: PoolHistorySnapshot = {
      chainId: 1,
      pool: "0xabc",
      from: 10,
      through: 10,
      hash: ZeroHash,
      logs: [deposit(10, 0)],
    };
    await store.replace(snapshot);
    expect(
      await store.append!({
        from: 11,
        through: 12,
        hash: ZeroHash,
        previous: ZeroHash,
        logs: [deposit(12, 1)],
      }),
    ).toBe(true);
    expect((await store.load())?.logs).toEqual([
      deposit(10, 0),
      deposit(12, 1),
    ]);
  });
});
