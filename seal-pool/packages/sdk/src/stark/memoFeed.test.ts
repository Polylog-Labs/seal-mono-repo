// The memo feed as a relayer answers it, and what one read of it may cost: where it starts, how it
// ends, and when the wallet is left to read memos by hash.
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toBeHex } from "ethers";
import { memoHash } from "./memo.js";
import { readMemoFeed } from "./memoFeed.js";
import {
  MEMO_FEED_PAGE,
  RateLimitedError,
  RelayerError,
  httpMemoStore,
  readMemoFeedPage,
  type MemoFeedPage,
  type MemoStore,
} from "./relay.js";
import { REPOSITORY } from "./testProver.js";

const wire = JSON.parse(
  readFileSync(
    `${REPOSITORY}scripts/tests/fixtures/relayer-wire/hash-based/memo-feed.json`,
    "utf8",
  ),
) as {
  request: { path: string };
  body: {
    entries: {
      sequence: number;
      memoHash: string;
      block: number;
      memo: string;
    }[];
    next: number;
    hasMore: boolean;
    head: number;
  };
};

afterEach(() => {
  vi.useRealTimers();
});

describe("a feed page from the relayer", () => {
  const answering = (body: BodyInit, init?: ResponseInit) => {
    const request = vi.fn(async (_url: string) => new Response(body, init));
    const store = httpMemoStore(
      "https://relayer.test",
      request as unknown as typeof fetch,
    );
    return { request, feed: store.feed! };
  };

  it("reads the relayer's own answer", async () => {
    const { request, feed } = answering(JSON.stringify(wire.body));
    const page = await feed(0, 2);
    expect(request.mock.calls[0][0]).toBe(
      `https://relayer.test${wire.request.path}`,
    );
    expect(page).toMatchObject({ next: 2, hasMore: false, head: 2 });
    expect(page.entries.map(({ sequence, block }) => [sequence, block])).toEqual(
      wire.body.entries.map(({ sequence, block }) => [sequence, block]),
    );
    for (const entry of page.entries)
      expect(memoHash(entry.memo!)).toBe(entry.memoHash);
  });

  it("leaves out a memo its hash does not bind", () => {
    const [first, second] = wire.body.entries;
    const page = readMemoFeedPage(
      { ...wire.body, entries: [{ ...first, memo: second.memo }, second] },
      0,
    );
    expect(page.entries[0].memo).toBeUndefined();
    expect(page.entries[1].memo).toBeDefined();
  });

  it("refuses a page that does not hold together", () => {
    const { entries } = wire.body;
    for (const [body, after, limit] of [
      [null, 0, 2],
      [{ ...wire.body, entries: [...entries].reverse() }, 0, 2],
      [wire.body, 1, 2],
      [wire.body, 0, 1],
      [{ ...wire.body, next: 1 }, 0, 2],
      [{ ...wire.body, hasMore: "no" }, 0, 2],
      [{ ...wire.body, head: -1 }, 0, 2],
      [{ ...wire.body, entries: [{ ...entries[0], memoHash: "0x1" }] }, 0, 2],
    ] as const)
      expect(() => readMemoFeedPage(body, after, limit)).toThrow(
        "invalid page",
      );
  });

  it("tells a rate limit, another refusal and an oversized answer apart", async () => {
    const limited = answering("", {
      status: 429,
      headers: { "retry-after": "7" },
    });
    const refused = await limited.feed(0, 2).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(RateLimitedError);
    expect((refused as RateLimitedError).retryAfterSeconds).toBe(7);
    await expect(answering("", { status: 404 }).feed(0, 2)).rejects.toThrow(
      RelayerError,
    );
    await expect(answering(" ".repeat(20_000)).feed(0, 2)).rejects.toThrow(
      "Oversized",
    );
  });
});

type Entry = Required<MemoFeedPage["entries"][number]>;

/** `count` memos, each in the block of its sequence but those `late` names. */
function memos(count: number, late: Record<number, number> = {}): Entry[] {
  return Array.from({ length: count }, (_, i) => {
    const memo = toBeHex(i + 1, 32);
    return {
      sequence: i + 1,
      memoHash: memoHash(memo),
      block: late[i + 1] ?? i + 1,
      memo,
    };
  });
}

/** A store that feeds `entries`, whose sequences are 1, 2, 3… */
function feeding(entries: Entry[]) {
  const store = {
    entries,
    get: async () => undefined,
    put: async () => {},
    feed: vi.fn(async (after: number, limit: number): Promise<MemoFeedPage> => {
      const page = store.entries.slice(after, after + limit);
      return {
        entries: page,
        next: page.at(-1)?.sequence ?? after,
        hasMore: after + page.length < store.entries.length,
        head: store.entries.length,
      };
    }),
  };
  return store satisfies MemoStore;
}
const from = (entries: Entry[], block: number) =>
  new Set(entries.filter((e) => e.block >= block).map((e) => e.memoHash));

describe("where a feed read starts", () => {
  it("searches for its block, then resumes from what it learned", async () => {
    const entries = memos(4_000);
    const store = feeding(entries);
    const wanted = from(entries, 3_001);
    const read = await readMemoFeed(store, wanted, 3_001);
    expect(read.complete).toBe(true);
    expect(read.memos.size).toBe(1_000);
    // The first page, about log2(4,000) small ones, and the pages of the last 1,000 memos.
    expect(store.feed.mock.calls.length).toBeLessThan(20);
    expect(
      store.feed.mock.calls.filter(([, limit]) => limit === MEMO_FEED_PAGE)
        .length,
    ).toBeLessThanOrEqual(4);
    store.feed.mockClear();
    const again = await readMemoFeed(store, from(entries, 3_900), 3_900);
    expect(again.memos.size).toBe(101);
    // No search: only pages, from the last known sequence before the block.
    expect(store.feed.mock.calls.every(([after]) => after > 3_000)).toBe(true);
    expect(store.feed.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it("is not misled by a late memo of an old block", async () => {
    // Sequence 2,001 opens a page of a full read; 2,251 is the search's first step.
    for (const late of [2_001, 2_251]) {
      const entries = memos(4_000, { [late]: 5 });
      const wanted = from(entries, 1_001);
      expect(wanted.size).toBe(2_999);
      const searched = await readMemoFeed(feeding(entries), wanted, 1_001);
      expect(searched.memos.size).toBe(2_999);
      const store = feeding(entries);
      await readMemoFeed(store, from(entries, 1), 1);
      const resumed = await readMemoFeed(store, wanted, 1_001);
      expect(resumed.memos.size).toBe(2_999);
    }
  });

  it("starts again when the store's feed did", async () => {
    const store = feeding(memos(1_200));
    await readMemoFeed(store, from(store.entries, 1), 1);
    // A new database: fewer memos, sequences from 1 and later blocks.
    store.entries = memos(20).map((e) => ({ ...e, block: e.block + 5_000 }));
    const read = await readMemoFeed(store, from(store.entries, 1), 5_001);
    expect(read.complete).toBe(true);
    expect(read.memos.size).toBe(20);
  });
});

describe("what a feed read may cost", () => {
  it("reads a large feed to its end", async () => {
    const entries = memos(50_000);
    const store = feeding(entries);
    const read = await readMemoFeed(store, from(entries, 1), 1);
    expect(read.complete).toBe(true);
    expect(read.memos.size).toBe(50_000);
    expect(store.feed).toHaveBeenCalledTimes(100);
  });

  it("gives up a feed that never ends, and leaves the memos to reads by hash", async () => {
    const [entry] = memos(1);
    const endless = {
      ...feeding([]),
      feed: vi.fn(async (after: number) => ({
        entries: [{ ...entry, sequence: after + 1 }],
        next: after + 1,
        hasMore: true,
        head: Number.MAX_SAFE_INTEGER,
      })),
    };
    const read = await readMemoFeed(endless, new Set([entry.memoHash]), 1);
    expect(read).toMatchObject({ complete: false, unavailable: true });
    // What it did give is kept.
    expect(read.memos.size).toBe(1);
    expect(endless.feed.mock.calls.length).toBeLessThan(70);

    const empty = {
      ...feeding([]),
      feed: vi.fn(async (after: number) => ({
        entries: [],
        next: after + 1,
        hasMore: true,
        head: Number.MAX_SAFE_INTEGER,
      })),
    };
    expect((await readMemoFeed(empty, new Set(), 1)).unavailable).toBe(true);
    expect(empty.feed).toHaveBeenCalledTimes(1);
  });

  it("gives up a feed that does not answer in time", async () => {
    vi.useFakeTimers();
    const silent = {
      ...feeding([]),
      feed: () => new Promise<MemoFeedPage>(() => {}),
    };
    const read = readMemoFeed(silent, new Set(["0x1"]), 1);
    await vi.advanceTimersByTimeAsync(70_000);
    expect(await read).toMatchObject({ complete: false, unavailable: true });
  });

  it("waits at most a minute for a rate limit, then leaves the feed", async () => {
    const entries = memos(10);
    const store = feeding(entries);
    const wanted = from(entries, 1);
    store.feed.mockRejectedValueOnce(new RateLimitedError(86_400));
    const at = 1_000_000;
    const limited = await readMemoFeed(store, wanted, 1, at);
    expect(limited).toMatchObject({ complete: false });
    expect(limited.unavailable).toBeUndefined();
    await readMemoFeed(store, wanted, 1, at + 59_000);
    expect(store.feed).toHaveBeenCalledTimes(1);
    store.feed.mockRejectedValueOnce(new RateLimitedError(86_400));
    const refused = await readMemoFeed(store, wanted, 1, at + 60_000);
    expect(refused.unavailable).toBe(true);
    // Asked again later, and a full read ends the count.
    const read = await readMemoFeed(store, wanted, 1, at + 360_000);
    expect(read.memos.size).toBe(10);
    store.feed.mockRejectedValueOnce(new RateLimitedError(1));
    expect(
      (await readMemoFeed(store, wanted, 1, at + 400_000)).unavailable,
    ).toBeUndefined();
  });
});
