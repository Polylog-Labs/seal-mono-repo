import { Log, type Provider, ZeroHash, toBeHex } from "ethers";
import { describe, expect, it, vi } from "vitest";
import { SEAL_POOL } from "./abi.js";
import {
  KEPT_DEPTH,
  LOG_SPAN,
  PoolHistory,
  decodePoolLog,
  appendedSnapshot,
  memoryHistoryStore,
} from "./history.js";

const deploymentBlock = 100;
const pool = toBeHex(0xabc, 20);
const word = (n: number) => toBeHex(n, 32);
const kept = deploymentBlock + 2;
const latest = kept + KEPT_DEPTH;

function fixture(head = latest) {
  const store = memoryHistoryStore();
  const getBlock = vi.fn(async (tag: number | "latest") => {
    const number = tag === "latest" ? head : tag;
    return { number, hash: word(number), timestamp: 1_700_000_000 + number };
  });
  type Range = { fromBlock: number; toBlock: number };
  const getLogs = vi.fn<(filter: Range) => Promise<Log[]>>();
  const provider = { getBlock, getLogs } as unknown as Provider;
  const history = new PoolHistory({
    chainId: 1,
    pool,
    deploymentBlock,
    provider,
    store,
  });
  function event(block: number, index: number, name: string, args: unknown[]) {
    return new Log(
      {
        ...SEAL_POOL.encodeEventLog(SEAL_POOL.getEvent(name)!, args),
        address: pool,
        blockNumber: block,
        blockHash: word(block),
        transactionIndex: 0,
        transactionHash: word(block + 1000),
        index,
        removed: false,
      },
      provider,
    );
  }
  const deposit = (block: number, leaf: number) =>
    event(block, 0, "Deposit", [7, word(10 + leaf), leaf, 50, 500, ZeroHash]);
  const first = deposit(deploymentBlock, 0);
  const second = deposit(deploymentBlock + 1, 1);
  getLogs.mockImplementation(async ({ fromBlock, toBlock }) =>
    [first, second].filter(
      (log) => log.blockNumber >= fromBlock && log.blockNumber <= toBlock,
    ),
  );
  return { history, store, getLogs, getBlock, event, first, second };
}

describe("pool history checkpoints", () => {
  it("replays a checkpoint saved before deferred ETH was decoded", async () => {
    const { history, store, getLogs, event } = fixture();
    const payee = toBeHex(12, 20);
    const payout = event(kept, 0, "Payout", [0, 12, 12, payee, payee, 0]);
    const deferred = event(kept, 1, "PayoutDeferred", [payee, 12]);
    await store.replace({
      chainId: 1,
      pool,
      from: deploymentBlock,
      through: kept,
      hash: word(kept),
      logs: [decodePoolLog(payout)!],
    });
    getLogs.mockImplementation(async ({ fromBlock }) =>
      fromBlock <= kept ? [payout, deferred] : [],
    );
    expect((await history.sync()).logs.map((l) => l.event)).toEqual([
      "Payout",
      "PayoutDeferred",
    ]);
    await history.sync();
    expect(getLogs).toHaveBeenLastCalledWith({
      address: pool,
      fromBlock: kept + 1,
      toBlock: latest,
    });
  });

  it("retries an incomplete page from deployment after a failed sync", async () => {
    const { history, store, getLogs, second } = fixture();
    getLogs.mockResolvedValueOnce([second]);

    await expect(history.sync()).rejects.toThrow("Leaf 0 is missing");
    const afterFailure = await store.load();
    expect((await history.sync()).leaves).toEqual([word(10), word(11)]);
    expect(afterFailure).toBeUndefined();
    expect(getLogs).toHaveBeenCalledTimes(2);
    expect(getLogs).toHaveBeenLastCalledWith({
      address: pool,
      fromBlock: deploymentBlock,
      toBlock: latest,
    });
    expect((await store.load())?.logs).toHaveLength(2);
  });

  it("recovers a checkpoint saved by an older wallet with a missing leaf", async () => {
    const { history, store, getLogs, second } = fixture();
    await store.replace({
      chainId: 1,
      pool,
      from: deploymentBlock,
      through: kept,
      hash: word(kept),
      logs: [decodePoolLog(second)!],
    });
    // The kept logs are checked when they are read, before any request.
    await expect(history.sync()).rejects.toThrow("Leaf 0 is missing");
    expect(getLogs).not.toHaveBeenCalled();
    expect(await store.load()).toBeUndefined();
    expect((await history.sync()).leaves).toEqual([word(10), word(11)]);
    expect(getLogs).toHaveBeenCalledExactlyOnceWith({
      address: pool,
      fromBlock: deploymentBlock,
      toBlock: latest,
    });
  });

  it("shares a sync, keeps only deep logs and rebuilds after a reorg", async () => {
    const { history, store, getLogs, getBlock, event, first, second } =
      fixture();
    const root = event(latest, 0, "RootCommitted", [word(30), 2]);
    getLogs.mockResolvedValueOnce([root, second, first]);
    const sync = history.sync();
    expect(history.sync()).toBe(sync);
    const view = await sync;
    expect(view.logs.map((log) => log.block)).toEqual([100, 101, latest]);
    expect(view.committedRoot(2)?.root).toBe(word(30));
    expect((await store.load())?.through).toBe(kept);
    expect((await store.load())?.logs).toHaveLength(2);

    // An interrupted tail download leaves the verified checkpoint intact.
    getLogs.mockRejectedValueOnce(new Error("offline"));
    await expect(history.sync()).rejects.toThrow("offline");
    expect((await history.sync()).roots).toEqual([]);
    expect(getLogs).toHaveBeenLastCalledWith({
      address: pool,
      fromBlock: kept + 1,
      toBlock: latest,
    });

    getBlock.mockResolvedValueOnce({
      number: kept,
      hash: word(900),
      timestamp: 1_700_000_100,
    });
    getLogs.mockResolvedValueOnce([first]);
    expect((await history.sync()).leaves).toEqual([word(10)]);
    expect(getLogs).toHaveBeenLastCalledWith({
      address: pool,
      fromBlock: deploymentBlock,
      toBlock: latest,
    });
    await history.reset();
    expect(await store.load()).toBeUndefined();
  });

  it("retries a provider's range limit without skipping a boundary log", async () => {
    const end = deploymentBlock + LOG_SPAN - 1;
    const { history, getLogs, first, event } = fixture(end);
    const middle = deploymentBlock + Math.floor(LOG_SPAN / 2);
    const second = event(middle, 0, "Deposit", [
      7,
      word(11),
      1,
      50,
      500,
      ZeroHash,
    ]);
    getLogs
      .mockRejectedValueOnce(new Error("block range limit"))
      .mockResolvedValueOnce([first])
      .mockResolvedValueOnce([second]);

    const view = await history.sync();
    expect(view.leaves).toEqual([word(10), word(11)]);
    expect(getLogs.mock.calls).toEqual([
      [{ address: pool, fromBlock: deploymentBlock, toBlock: end }],
      [{ address: pool, fromBlock: deploymentBlock, toBlock: middle - 1 }],
      [{ address: pool, fromBlock: middle, toBlock: end }],
    ]);
  });
});

describe("wallet logs from the compiled pool ABI", () => {
  it("decodes repeated deposits, payments and consolidations from out-of-order logs", async () => {
    const { history, getLogs, event } = fixture();
    const token = toBeHex(10, 20);
    const recipient = toBeHex(11, 20);
    const relayer = toBeHex(12, 20);
    const nfs = Array.from({ length: 8 }, (_, i) => word(40 + i));
    const deposit = (index: number) =>
      event(100, index + 1, "Deposit", [7, word(10), index, 50, 500, word(90)]);
    const payment = event(101, 0, "Transact", [
      word(20),
      word(21),
      word(11),
      word(12),
      word(13),
      2,
      word(95),
      ZeroHash,
    ]);
    const merge = event(102, 0, "Consolidate", [
      nfs,
      word(14),
      5,
      word(96),
      word(91),
    ]);
    getLogs.mockResolvedValueOnce(
      [
        event(100, 0, "PositionRegistered", [7, token, 1]),
        deposit(0),
        deposit(1),
        payment,
        event(101, 1, "Payout", [7, 250, 25, recipient, relayer, 3]),
        event(101, 2, "PayoutDeferred", [recipient, 22]),
        merge,
      ].reverse(),
    );

    const view = await history.sync();
    expect(view.indicesOf(word(10))).toEqual([0, 1]);
    expect(view.indexOf(word(10))).toBe(0);
    expect(view.spentBy(word(20))).toBe(payment.transactionHash);
    expect(view.spentBy(nfs[7])).toBe(merge.transactionHash);
    expect(view.logs).toMatchObject([
      { event: "PositionRegistered", positionId: word(7), token, mode: 1 },
      { event: "Deposit", amount: "50", shares: "500", leaf: 0 },
      { event: "Deposit", amount: "50", shares: "500", leaf: 1 },
      { event: "Transact", firstIndex: 2, memoHash: word(95) },
      {
        event: "Payout",
        shares: "250",
        assets: "25",
        recipient,
        relayer,
        fee: "3",
      },
      { event: "PayoutDeferred", payee: recipient, amount: "22" },
      { event: "Consolidate", leaf: 5, nf: nfs, memoHash: word(96) },
    ]);
    expect(view.rebuildLogs().logs).toMatchObject([
      { event: "Deposit", hint: word(90), index: 0 },
      { event: "Deposit", hint: word(90), index: 1 },
      { event: "Transact", cm: [word(11), word(12), word(13)] },
      { event: "Consolidate", hint: word(91), cm: word(14) },
    ]);
    expect(view.witnessLeaves(0)).toEqual([]);
    expect(() => view.witnessLeaves(7)).toThrow(/history has not read/);
  });

  it("recovers the complete page if the first deposit data was truncated", async () => {
    const { history, store, getLogs, first, second } = fixture();
    const truncated = new Log({ ...first, data: "0x" }, first.provider);
    expect(decodePoolLog(truncated)).toBeUndefined();
    getLogs.mockResolvedValueOnce([truncated, second]);
    await expect(history.sync()).rejects.toThrow("Leaf 0 is missing");
    expect(await store.load()).toBeUndefined();
    expect((await history.sync()).leaves).toEqual([word(10), word(11)]);
  });

  it("waits for a mined head and a canonical response after a reorg", async () => {
    const { history, getBlock, getLogs, first, store } = fixture();
    getBlock.mockResolvedValueOnce({ number: latest, hash: "", timestamp: 0 });
    await expect(history.sync()).rejects.toThrow("no latest block");
    expect(getLogs).not.toHaveBeenCalled();

    const removed = new Log({ ...first, removed: true }, first.provider);
    getLogs.mockResolvedValueOnce([removed]);
    await expect(history.sync()).rejects.toThrow("removed log");
    expect(await store.load()).toBeUndefined();
    expect((await history.sync()).leaves).toEqual([word(10), word(11)]);
  });

  it.each([{ chainId: 11155111 }, { pool: toBeHex(123, 20) }, { from: 99 }])(
    "reads from deployment when the store belongs elsewhere: %o",
    async (other) => {
      const { history, getLogs, store } = fixture();
      await store.replace({
        chainId: 1,
        pool,
        from: deploymentBlock,
        through: kept,
        hash: word(kept),
        logs: [],
        ...other,
      });
      expect((await history.sync()).leaves).toEqual([word(10), word(11)]);
      expect(getLogs).toHaveBeenCalledWith({
        address: pool,
        fromBlock: deploymentBlock,
        toBlock: latest,
      });
      expect(await store.load()).toMatchObject({
        chainId: 1,
        pool,
        from: deploymentBlock,
      });
    },
  );
});

describe("a reset during a read", () => {
  it("waits for it, and the next read starts from the deployment", async () => {
    const { history, store, getBlock, getLogs, first, second } = fixture();
    await history.sync();
    getBlock.mockImplementation(async (tag: number | "latest") => {
      const number = tag === "latest" ? latest + 10 : tag;
      return { number, hash: word(number), timestamp: 1_700_000_000 + number };
    });
    let answer!: () => void;
    const asked = new Promise<void>((reading) => {
      getLogs.mockImplementationOnce(() => {
        reading();
        return new Promise((resolve) => (answer = () => resolve([])));
      });
    });
    const poll = history.sync();
    await asked;
    const reset = history.reset();
    const after = reset.then(() => history.sync());
    answer();
    expect((await poll).leaves).toEqual([word(10), word(11)]);
    expect((await after).leaves).toEqual([word(10), word(11)]);
    expect(getLogs).toHaveBeenLastCalledWith({
      address: pool,
      fromBlock: deploymentBlock,
      toBlock: latest + 10,
    });
    expect((await store.load())?.logs).toEqual(
      [first, second].map((log) => decodePoolLog(log)),
    );
  });

  it("holds back a sync asked for before it ends", async () => {
    const { history, store } = fixture();
    await history.sync();
    let cleared!: () => void;
    vi.spyOn(store, "clear").mockImplementationOnce(
      () => new Promise((resolve) => (cleared = resolve)),
    );
    const replace = vi.spyOn(store, "replace");
    const reset = history.reset();
    const sync = history.sync();
    await vi.waitFor(() => expect(cleared).toBeDefined());
    expect(replace).not.toHaveBeenCalled();
    cleared();
    await reset;
    expect((await sync).leaves).toEqual([word(10), word(11)]);
    expect(replace).toHaveBeenCalledTimes(1);
  });
});

describe("a chunk for the kept snapshot", () => {
  it("joins it only at the same block of the same fork", () => {
    const kept = {
      chainId: 1,
      pool,
      from: deploymentBlock,
      through: 150,
      hash: word(150),
      logs: [],
    };
    const chunk = {
      from: 151,
      through: 160,
      hash: word(160),
      previous: word(150),
      logs: [],
    };
    expect(appendedSnapshot(kept, chunk)).toEqual({
      ...kept,
      through: 160,
      hash: word(160),
    });
    // Another page kept blocks 101 to 150 of a fork since dropped: the caller writes it whole.
    expect(
      appendedSnapshot({ ...kept, hash: word(9) }, chunk),
    ).toBeUndefined();
    expect(
      appendedSnapshot(kept, { ...chunk, from: 101, previous: word(100) }),
    ).toBeUndefined();
    // Kept through the same block or further: left as it is.
    const further = { ...kept, through: 160, hash: word(160) };
    expect(appendedSnapshot(further, chunk)).toBe(further);
    expect(
      appendedSnapshot({ ...further, hash: word(9) }, chunk),
    ).toBeUndefined();
    expect(
      appendedSnapshot({ ...further, through: 170, hash: word(170) }, chunk),
    ).toMatchObject({ through: 170 });
  });
});

describe("a cold download", () => {
  it("keeps each deep page as it arrives, so a failed download resumes after it", async () => {
    const head = deploymentBlock + 1_000;
    const { store, getLogs, getBlock, first, second } = fixture(head);
    let call = 0;
    getLogs.mockImplementation(async ({ fromBlock, toBlock }) => {
      call++;
      if (call === 1) throw new Error("query returned more than 10000 results");
      if (call === 3) throw new Error("connection closed");
      return [first, second].filter(
        (log) => log.blockNumber >= fromBlock && log.blockNumber <= toBlock,
      );
    });
    const provider = { getBlock, getLogs } as unknown as Provider;
    const open = () =>
      new PoolHistory({ chainId: 1, pool, deploymentBlock, provider, store });
    await expect(open().sync()).rejects.toThrow("connection closed");
    // The first half was kept, through its last log, before the second failed.
    const saved = await store.load();
    expect(saved?.through).toBe(deploymentBlock + 1);
    expect(saved?.hash).toBe(word(deploymentBlock + 1));
    expect(saved?.logs).toHaveLength(2);
    // A reload goes on from there.
    const view = await open().sync();
    expect(view.leaves).toEqual([word(10), word(11)]);
    expect(getLogs.mock.calls[3][0]).toMatchObject({
      fromBlock: deploymentBlock + 2,
      toBlock: head,
    });
    expect((await store.load())?.through).toBe(head - KEPT_DEPTH);
  });

  it("appends what a warm sync adds and never writes the kept logs again", async () => {
    const head = deploymentBlock + 1_000;
    const { history, store, event, getLogs, getBlock, first, second } =
      fixture(head);
    const later = event(head - 60, 0, "RootCommitted", [word(30), 2]);
    getLogs.mockImplementation(async ({ fromBlock, toBlock }) =>
      [first, second, later].filter(
        (log) => log.blockNumber >= fromBlock && log.blockNumber <= toBlock,
      ),
    );
    const replace = vi.spyOn(store, "replace");
    const append = vi.spyOn(store, "append");
    // The first sync: one page, written whole; the root is still too shallow to keep.
    await history.sync();
    expect(replace).toHaveBeenCalledTimes(1);
    expect(append).not.toHaveBeenCalled();
    expect((await store.load())?.logs).toHaveLength(2);
    // Ten blocks later the root is deep: only it is written.
    getBlock.mockImplementation(async (tag: number | "latest") => {
      const number = tag === "latest" ? head + 10 : tag;
      return { number, hash: word(number), timestamp: 1_700_000_000 + number };
    });
    const view = await history.sync();
    expect(view.committedRoot(2)?.root).toBe(word(30));
    expect(replace).toHaveBeenCalledTimes(1);
    expect(append).toHaveBeenCalledExactlyOnceWith({
      from: head - KEPT_DEPTH + 1,
      through: head + 10 - KEPT_DEPTH,
      hash: word(head + 10 - KEPT_DEPTH),
      previous: word(head - KEPT_DEPTH),
      logs: [decodePoolLog(later)],
    });
    expect((await store.load())?.logs).toHaveLength(3);
  });
});
