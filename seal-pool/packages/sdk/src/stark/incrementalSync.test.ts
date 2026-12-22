// A warm sync reads only what changed: the notes its words rebuild are found once per log, the
// pool's view is extended rather than rebuilt, and memos come from the store's feed. Its results
// must be exactly a cold sync's, and the notes those of the prover's `rebuild` over every log.
import { describe, expect, it, vi } from "vitest";
import { loadNodeProver } from "./testProver.js";
import { TestPool, type PoolNote } from "./testPool.js";
import {
  PositionWallet,
  emptyPositionWalletState,
  type PositionWalletOptions,
} from "./wallet.js";
import { KEPT_DEPTH, PoolView, memoryHistoryStore } from "./history.js";
import { DISCOVERY_CHUNK } from "./discovery.js";
import { memoHash, openNoteMemo, randomBlind, wordKeys } from "./memo.js";
import {
  MEMO_READS_AT_ONCE,
  RateLimitedError,
  RelayerError,
  memoryMemoStore,
  type MemoFeedPage,
  type MemoStore,
} from "./relay.js";
import type { StarkHelpers } from "./types.js";

const h = await loadNodeProver();
const WORDS =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";
const CHAIN = 11155111n;
const POOL = "0x00000000000000000000000000000000000000a1";
const USDC = {
  id: "0x0000000000000000000000000000000000000000000000000000000000000011",
  token: "0x0000000000000000000000000000000000000011",
  mode: "idle",
  symbol: "USDC",
  decimals: 6,
} as const;

function testPool(seed = 7) {
  return new TestPool({
    helpers: h,
    words: WORDS,
    chainId: CHAIN,
    pool: POOL,
    position: USDC.id,
    token: USDC.token,
    seed,
  });
}

/** The prover's helpers, counting the logs `rebuild` reads. */
function counting() {
  const read = { calls: 0, logs: 0 };
  const helpers: StarkHelpers = {
    ...(h as StarkHelpers),
    rebuild(words, chainId, pool, logs) {
      read.calls++;
      read.logs += (JSON.parse(logs) as { logs: unknown[] }).logs.length;
      return h.rebuild(words, chainId, pool, logs);
    },
  };
  return { helpers, read };
}

function walletOn(
  pool: TestPool,
  options: Partial<PositionWalletOptions> = {},
) {
  return new PositionWallet({
    chainId: CHAIN,
    pool: POOL,
    deploymentBlock: 1,
    positions: [USDC],
    rpc: pool.provider,
    words: WORDS,
    helpers: h,
    prove: (() => {
      throw new Error("no proofs here");
    }) as never,
    state: emptyPositionWalletState(CHAIN, POOL),
    save: async () => {},
    historyStore: memoryHistoryStore(),
    ...options,
  });
}

const summary = (w: PositionWallet, view: PoolView) =>
  w.notes(view).map((n) => ({
    index: n.index,
    cm: n.cm,
    nf: n.nf,
    position: n.position,
    shares: n.shares,
    spent: n.spent,
    kind: n.kind,
    source: n.source,
  }));
const balance = (w: PositionWallet, view: PoolView) =>
  w.spendable(view, USDC.id).reduce((sum, n) => sum + n.shares, 0n);
/** What every sync before this change computed: `rebuild` over every log, its spent flags. */
const reference = (view: PoolView) =>
  h
    .rebuild(WORDS, CHAIN, POOL, JSON.stringify(view.rebuildLogs()))
    .notes.map((n) => ({
      index: n.index,
      cm: n.note.cm!.toLowerCase(),
      shares: BigInt(n.note.shares!),
      spent: n.spent,
    }));

/** A view over the same logs, built from scratch. */
const fresh = (view: PoolView) => new PoolView(view.head, [...view.logs]);

function sameView(a: PoolView, b: PoolView) {
  expect(a.logCount).toBe(b.logCount);
  expect(a.logs).toEqual(b.logs);
  expect(a.leaves).toEqual(b.leaves);
  expect(a.leafCount).toBe(b.leafCount);
  expect(a.positions).toEqual(b.positions);
  expect(a.roots).toEqual(b.roots);
  expect([...a.spent].sort()).toEqual([...b.spent].sort());
  for (const cm of b.leaves.slice(-40)) {
    expect(a.indexOf(cm)).toBe(b.indexOf(cm));
    expect(a.indicesOf(cm)).toEqual(b.indicesOf(cm));
  }
  for (const nf of [...b.spent].slice(-40))
    expect(a.spentBy(nf)).toBe(b.spentBy(nf));
  for (const leaves of [0, 1, Math.floor(b.leafCount / 2), b.leafCount]) {
    expect(a.committedRoot(leaves)).toEqual(b.committedRoot(leaves));
    expect(a.firstRoot(leaves)).toEqual(b.firstRoot(leaves));
    expect(a.witnessLeaves(leaves)).toEqual(b.witnessLeaves(leaves));
  }
}

/** One block of activity: others' deposits and actions, the account's deposits, splits and spends. */
function activity(pool: TestPool, held: PoolNote[], round: number) {
  for (let i = 0; i < 6; i++) pool.otherDeposit();
  held.push(pool.deposit(100n + BigInt(round)));
  pool.otherTransact();
  if (held.length > 2 && round % 2) {
    // The account splits two of its notes: both spent, two new ones.
    const spent = held.splice(0, 2);
    held.push(...pool.split(spent, 30n + BigInt(round), 5n));
  }
  if (held.length > 3 && round % 3 === 0)
    // Someone spends one of the account's notes (a claimed payment, say).
    pool.otherTransact([held.shift()!.nf]);
  pool.commit();
  pool.mine();
}

describe("a warm sync", () => {
  it("finds the same notes, balances and spent flags as a cold one, across reorganisations", async () => {
    const pool = testPool();
    const { helpers, read } = counting();
    const warm = walletOn(pool, { helpers });
    const held: PoolNote[] = [];
    const views: { view: PoolView; logs: PoolView["logs"] }[] = [];
    const check = async () => {
      const view = await warm.sync();
      views.push({ view, logs: [...view.logs] });
      const cold = walletOn(pool);
      const coldView = await cold.sync();
      sameView(view, coldView);
      sameView(view, fresh(view));
      expect(summary(warm, view)).toEqual(summary(cold, coldView));
      expect(balance(warm, view)).toBe(balance(cold, coldView));
      expect(
        summary(warm, view)
          .filter((n) => n.source === "words")
          .map(({ index, cm, shares, spent }) => ({
            index,
            cm,
            shares,
            spent,
          })),
      ).toEqual(reference(view));
      return view;
    };
    for (let round = 0; round < 12; round++) {
      activity(pool, held, round);
      // Sometimes deep enough to keep, sometimes still in the tail.
      pool.mine(round % 4 === 3 ? KEPT_DEPTH + 5 : 3);
      await check();
    }
    expect(held.length).toBeGreaterThan(3);
    const before = summary(warm, views.at(-1)!.view);
    expect(before.filter((n) => !n.spent).length).toBeGreaterThan(0);
    expect(before.some((n) => n.spent)).toBe(true);

    // A sync with nothing new reads only the shallow tail's logs again.
    read.logs = 0;
    const idle = await check();
    expect(read.logs).toBeLessThan(idle.logCount / 4);
    // Every read of the same view after its sync rebuilds nothing.
    read.calls = 0;
    for (let i = 0; i < 14; i++) warm.notes(idle);
    expect(read.calls).toBe(0);

    // A reorganisation inside the tail: the last blocks are replaced by others.
    pool.reorg(3);
    const replaced = pool.deposit(777n);
    pool.otherTransact([held[0].nf]);
    pool.mine(2);
    const tail = await check();
    expect(summary(warm, tail).find((n) => n.cm === replaced.cm)).toBeDefined();

    // A reorganisation deeper than the kept logs: the history reads every log again.
    pool.reorg(KEPT_DEPTH + 10);
    activity(pool, held, 99);
    pool.mine(KEPT_DEPTH + 2);
    await check();

    // Earlier views are as they were read: a later sync changes none of them.
    for (const { view, logs } of views) {
      expect(view.logs).toEqual(logs);
      sameView(view, new PoolView(view.head, logs));
    }
  }, 60_000);

  it("reads a pool larger than one piece in pieces, with the same notes", async () => {
    const pool = testPool(3);
    const held: PoolNote[] = [];
    for (let round = 0; round < 5; round++) {
      for (let i = 0; i < (DISCOVERY_CHUNK * 2) / 3; i++) pool.otherDeposit();
      activity(pool, held, round);
    }
    pool.mine(KEPT_DEPTH + 1);
    const { helpers, read } = counting();
    const w = walletOn(pool, { helpers });
    const view = await w.sync();
    expect(view.logCount).toBeGreaterThan(DISCOVERY_CHUNK * 2);
    expect(read.calls).toBeGreaterThan(2);
    expect(
      summary(w, view)
        .filter((n) => n.source === "words")
        .map(({ index, cm, shares, spent }) => ({ index, cm, shares, spent })),
    ).toEqual(reference(view));
  }, 60_000);

  it("starts discovery at the account's creation block and still reads every leaf", async () => {
    const pool = testPool(5);
    const early = pool.deposit(11n);
    pool.mine(4);
    const start = pool.head + 1;
    const late = pool.deposit(22n);
    pool.mine(KEPT_DEPTH + 1);
    const from = walletOn(pool, { startBlock: start });
    const view = await from.sync();
    expect(summary(from, view).map((n) => n.cm)).toEqual([late.cm]);
    expect(view.leafCount).toBe(2);
    expect(view.indexOf(early.cm)).toBe(0);
    // Without one (a restore from the words alone), from the deployment.
    const all = walletOn(pool);
    expect(summary(all, await all.sync()).map((n) => n.cm)).toEqual([
      early.cm,
      late.cm,
    ]);
  });
});

/** A memo store with a feed in pages of `page` memos, counting its reads. */
function feedStore(page = 3) {
  const memos = memoryMemoStore();
  const entries: MemoFeedPage["entries"] = [];
  const reads = { get: 0, feed: 0 };
  let failAt: number | undefined;
  const store: MemoStore & {
    back(memo: string, memoHash: string, block: number): void;
    failOnce(call: number): void;
    reads: typeof reads;
  } = {
    reads,
    get: async (hash) => {
      reads.get++;
      return memos.get(hash);
    },
    put: (memo) => memos.put(memo),
    feed: async (after, limit) => {
      reads.feed++;
      if (failAt !== undefined && reads.feed >= failAt) {
        failAt = undefined;
        throw new RateLimitedError(0);
      }
      const next = entries.filter((e) => e.sequence > after);
      const taken = next.slice(0, Math.min(limit, page));
      return {
        entries: taken,
        next: taken.at(-1)?.sequence ?? after,
        hasMore: next.length > taken.length,
        head: entries.at(-1)?.sequence ?? 0,
      };
    },
    back(memo, memoHash, block) {
      entries.push({ sequence: entries.length + 1, memoHash, block, memo });
    },
    failOnce(call) {
      failAt = reads.feed + call;
    },
  };
  return store;
}

describe("memos through the store's feed", () => {
  it("opens the same payments as reading each memo, with reads only for what the feed lacks", async () => {
    const pool = testPool(11);
    const address = walletOn(pool).paymentAddress();
    const byHash = memoryMemoStore();
    const fed = feedStore();
    const payments: string[] = [];
    for (let round = 0; round < 8; round++) {
      for (let i = 0; i < 3; i++) {
        const other = pool.otherMemo();
        await byHash.put(other.memo);
        await fed.put(other.memo);
        fed.back(other.memo, memoHash(other.memo), other.block);
      }
      const paid = pool.directPayment(
        address,
        10n + BigInt(round),
        randomBlind(),
      );
      payments.push(paid.cm);
      await byHash.put(paid.memo);
      await fed.put(paid.memo);
      // One payment's memo reached the store after its event was indexed: not in the feed.
      if (round !== 5) fed.back(paid.memo, memoHash(paid.memo), paid.block);
      pool.mine(round % 3 ? 2 : KEPT_DEPTH + 1);
    }
    pool.mine(KEPT_DEPTH + 1);
    const asked = walletOn(pool, { memos: byHash });
    const read = walletOn(pool, { memos: fed });
    await asked.sync();
    // The feed answers 429 on its second page: the sync keeps what it covered.
    fed.failOnce(2);
    await read.sync();
    expect(read.state.memosScanned).toBeLessThan(asked.state.memosScanned);
    const view = await read.sync();
    expect(read.state.memosScanned).toBe(asked.state.memosScanned);
    expect(read.state.notes).toEqual(asked.state.notes);
    expect(read.state.announced).toEqual(asked.state.announced);
    expect(read.state.notes.map((n) => n.cm)).toEqual(payments);
    expect(summary(read, view)).toEqual(summary(asked, await asked.sync()));
    // Only the payment the feed lacks was read by hash.
    expect(fed.reads.get).toBe(1);
  }, 60_000);

  it("resumes the feed at the block a saved cursor names, without searching again", async () => {
    const pool = testPool(13);
    const address = walletOn(pool).paymentAddress();
    const saved: { points?: readonly (readonly [number, number])[] } = {};
    const fedStore = () => {
      const store = feedStore(500);
      store.feedPoints = {
        load: () => saved.points,
        save: (points) => (saved.points = points),
      };
      return store;
    };
    const backed: { memo: string; block: number }[] = [];
    const others = (count: number) => {
      for (let i = 0; i < count; i++) {
        backed.push(pool.otherMemo());
        pool.mine(3);
      }
    };
    others(12);
    pool.mine(KEPT_DEPTH + 1);
    const first = fedStore();
    for (const { memo, block } of backed)
      first.back(memo, memoHash(memo), block);
    const state = emptyPositionWalletState(CHAIN, POOL);
    await walletOn(pool, { memos: first, state }).sync();
    expect(first.reads.feed).toBe(1);
    expect(first.reads.get).toBe(0);
    expect(saved.points?.length).toBeGreaterThan(0);
    others(10);
    const paid = pool.directPayment(address, 9n, randomBlind());
    backed.push(paid);
    pool.mine(KEPT_DEPTH + 1);
    // A new page load: a new store object, the same saved points.
    const second = fedStore();
    for (const { memo, block } of backed)
      second.back(memo, memoHash(memo), block);
    await second.put(paid.memo);
    const w = walletOn(pool, { memos: second, state });
    await w.sync();
    expect(w.state.notes.map((n) => n.cm)).toEqual([paid.cm]);
    expect(second.reads.feed).toBe(1);
    expect(second.reads.get).toBe(0);
  }, 60_000);

  it("reads a few new memos by hash", async () => {
    const pool = testPool(29);
    const address = walletOn(pool).paymentAddress();
    const fed = feedStore(500);
    const paid = pool.directPayment(address, 2n, randomBlind());
    await fed.put(paid.memo);
    fed.back(paid.memo, memoHash(paid.memo), paid.block);
    pool.mine(2);
    const w = walletOn(pool, { memos: fed });
    await w.sync();
    expect(w.state.notes.map((n) => n.cm)).toEqual([paid.cm]);
    expect(fed.reads).toEqual({ get: 1, feed: 0 });
  });

  it("reads memos by hash from a relayer without a feed", async () => {
    const pool = testPool(17);
    const address = walletOn(pool).paymentAddress();
    const memos = memoryMemoStore();
    const paid = pool.directPayment(address, 3n, randomBlind());
    await memos.put(paid.memo);
    pool.mine(KEPT_DEPTH + 1);
    const get = vi.fn(memos.get);
    const store: MemoStore = {
      get,
      put: memos.put,
      feed: async () => {
        throw new RelayerError(404, "Not found");
      },
    };
    const w = walletOn(pool, { memos: store });
    await w.sync();
    expect(w.state.notes.map((n) => n.cm)).toEqual([paid.cm]);
    expect(get).toHaveBeenCalledTimes(1);
  });
});

describe("a feed that fails", () => {
  it("leaves memos to reads by hash, then skips the feed for a while", async () => {
    const pool = testPool(23);
    const address = walletOn(pool).paymentAddress();
    const memos = memoryMemoStore();
    const pay = async (shares: bigint) => {
      for (let i = 0; i < MEMO_READS_AT_ONCE; i++)
        await memos.put(pool.otherMemo().memo);
      const paid = pool.directPayment(address, shares, randomBlind());
      await memos.put(paid.memo);
      return paid;
    };
    const paid = await pay(5n);
    pool.mine(KEPT_DEPTH + 1);
    const feed = vi.fn(async (): Promise<MemoFeedPage> => {
      throw new RelayerError(503, "Relayer: 503");
    });
    const get = vi.fn(memos.get);
    const store: MemoStore = { get, put: memos.put, feed };
    const w = walletOn(pool, { memos: store });
    await w.sync();
    expect(feed).toHaveBeenCalledTimes(1);
    expect(w.state.notes.map((n) => n.cm)).toEqual([paid.cm]);
    expect(get).toHaveBeenCalledTimes(MEMO_READS_AT_ONCE + 1);
    const later = await pay(6n);
    pool.mine(2);
    await w.sync();
    expect(w.state.notes.map((n) => n.cm)).toEqual([paid.cm, later.cm]);
    expect(feed).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledTimes(2 * (MEMO_READS_AT_ONCE + 1));
  });
});

describe("a feed that never ends", () => {
  it("does not hold a sync: its memos are read by hash", async () => {
    const pool = testPool(31);
    const address = walletOn(pool).paymentAddress();
    const memos = memoryMemoStore();
    for (let i = 0; i < MEMO_READS_AT_ONCE; i++)
      await memos.put(pool.otherMemo().memo);
    const paid = pool.directPayment(address, 5n, randomBlind());
    await memos.put(paid.memo);
    pool.mine(KEPT_DEPTH + 1);
    const feed = vi.fn(
      async (after: number): Promise<MemoFeedPage> => ({
        entries: [],
        next: after + 1,
        hasMore: true,
        head: Number.MAX_SAFE_INTEGER,
      }),
    );
    const w = walletOn(pool, {
      memos: { get: memos.get, put: memos.put, feed },
    });
    await w.sync();
    expect(feed).toHaveBeenCalledTimes(1);
    expect(w.state.notes.map((n) => n.cm)).toEqual([paid.cm]);
  });
});

describe("the account's view key", () => {
  it("opens memos through the injected opener", async () => {
    const pool = testPool(19);
    const address = walletOn(pool).paymentAddress();
    const memos = memoryMemoStore();
    const paid = pool.directPayment(address, 4n, randomBlind());
    await memos.put(paid.memo);
    pool.mine(2);
    const openMemos = vi.fn(
      async (
        viewing: { publicKey: Uint8Array; secretKey: Uint8Array },
        chainId: bigint,
        poolAddress: string,
        list: readonly string[],
      ) => list.map((m) => openNoteMemo(viewing, chainId, poolAddress, m)),
    );
    const w = walletOn(pool, { memos, openMemos });
    await w.sync();
    expect(openMemos).toHaveBeenCalledTimes(1);
    expect(openMemos.mock.calls[0][0].publicKey).toEqual(
      wordKeys(WORDS).viewing.publicKey,
    );
    expect(w.state.notes.map((n) => n.cm)).toEqual([paid.cm]);
  });
});
