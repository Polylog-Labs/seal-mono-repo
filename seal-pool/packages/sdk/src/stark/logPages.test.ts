import { type Provider, ZeroHash, toBeHex } from "ethers";
import { describe, expect, it, vi } from "vitest";
import { PoolHistory, memoryHistoryStore } from "./history.js";
import { LOG_SHRINKS, logRanges } from "./logPages.js";
import { chainReads } from "./statement.js";

const start = 100;
const pool = toBeHex(1, 20);
const token = toBeHex(2, 20);

function fixture(blocks: number) {
  const end = start + blocks - 1;
  const getLogs = vi.fn(
    async (_filter: { fromBlock: number; toBlock: number }) => [],
  );
  const provider = {
    getBlock: async () => ({ number: end, hash: ZeroHash, timestamp: 1000 }),
    getLogs,
  } as unknown as Provider;
  const store = memoryHistoryStore();
  const history = new PoolHistory({
    chainId: 1,
    pool,
    deploymentBlock: start,
    provider,
    store,
  });
  return {
    provider,
    getLogs,
    store,
    ranges: () =>
      getLogs.mock.calls.map(([filter]) => [filter.fromBlock, filter.toBlock]),
    wallet: () => history.sync(),
    statement: () =>
      chainReads(provider, start).transfersInto(token, pool, end),
  };
}

it("keeps the newest unread block on a split and pages back to the inclusive floor", async () => {
  const rpc = fixture(50_005);
  rpc.getLogs.mockRejectedValueOnce(new Error("maximum 20,000 blocks"));
  const pages = [];
  for await (const page of logRanges(
    rpc.provider,
    { address: pool },
    start,
    50_104,
    "backward",
  ))
    pages.push([page.from, page.through]);
  expect(pages).toEqual([
    [30_105, 50_104],
    [10_105, 30_104],
    [100, 10_104],
  ]);
  expect(rpc.ranges()).toEqual([[105, 50_104], ...pages]);
});

it("a backward read stops without querying the rest of the history", async () => {
  const rpc = fixture(10);
  rpc.getLogs.mockRejectedValueOnce(new Error("response size limit"));
  for await (const page of logRanges(rpc.provider, {}, 100, 109, "backward")) {
    expect(page.from).toBe(105);
    break;
  }
  expect(rpc.ranges()).toEqual([
    [100, 109],
    [105, 109],
  ]);
});

describe.each(["wallet", "statement"] as const)("%s log queries", (reader) => {
  it("halves the actual page and resumes at the first unread block", async () => {
    const rpc = fixture(5);
    rpc.getLogs.mockRejectedValueOnce(
      new Error("query returned more than 10000 results"),
    );
    await rpc[reader]();
    expect(rpc.ranges()).toEqual([
      [100, 104],
      [100, 101],
      [102, 103],
      [104, 104],
    ]);
  });

  it("uses the limit a server states only in the error's data", async () => {
    const rpc = fixture(3_000);
    rpc.getLogs.mockRejectedValueOnce(
      Object.assign(new Error("invalid params"), {
        code: -32602,
        data: "Block range too large: maximum 1,400 blocks without an access key.",
      }),
    );
    await rpc[reader]();
    expect(rpc.ranges()).toEqual([
      [100, 3_099],
      [100, 1_499],
      [1_500, 2_899],
      [2_900, 3_099],
    ]);
  });

  it("retries the short final page once and preserves the successful pages", async () => {
    const rpc = fixture(50_002);
    rpc.getLogs.mockResolvedValueOnce([]).mockRejectedValueOnce(
      Object.assign(new Error("could not coalesce error"), {
        error: { message: "block range limit" },
      }),
    );
    await rpc[reader]();
    expect(rpc.ranges()).toEqual([
      [100, 50_099],
      [50_100, 50_101],
      [50_100, 50_100],
      [50_101, 50_101],
    ]);
  });

  it.each([
    Object.assign(new Error("request timeout"), { code: "TIMEOUT" }),
    Object.assign(new Error("server response 503"), { status: 503 }),
    Object.assign(new Error("bad response"), { response: { statusCode: 502 } }),
    Object.assign(new Error("server response 413"), { status: 413 }),
    new Error("Payload Too Large"),
    new Error("upstream request timed out"),
  ])("halves the page after $message", async (failure) => {
    const rpc = fixture(5);
    rpc.getLogs.mockRejectedValueOnce(failure);
    await rpc[reader]();
    expect(rpc.ranges()).toEqual([
      [100, 104],
      [100, 101],
      [102, 103],
      [104, 104],
    ]);
  });

  it("gives up on a server that keeps timing out", async () => {
    const rpc = fixture(100_000);
    const failure = Object.assign(new Error("timeout"), { code: "TIMEOUT" });
    rpc.getLogs.mockRejectedValue(failure);
    await expect(rpc[reader]()).rejects.toBe(failure);
    expect(rpc.getLogs).toHaveBeenCalledTimes(LOG_SHRINKS + 1);
  });

  it("stops at a single block even when the provider reports a range limit", async () => {
    const rpc = fixture(1);
    const failure = new Error("response size exceeded");
    rpc.getLogs.mockRejectedValue(failure);
    await expect(rpc[reader]()).rejects.toBe(failure);
    expect(rpc.ranges()).toEqual([[100, 100]]);
  });

  it.each([
    new Error("HTTP 429 Too Many Requests"),
    Object.assign(new Error("response size limit"), {
      response: { statusCode: 429 },
    }),
    Object.assign(new Error("block range limit"), { status: 429 }),
    new Error("rate limit exceeded"),
    new Error("connection closed"),
    new Error("block range extends beyond current head block"),
  ])(
    "propagates $message without requesting smaller pages",
    async (failure) => {
      const rpc = fixture(100);
      rpc.getLogs.mockRejectedValue(failure);
      await expect(rpc[reader]()).rejects.toBe(failure);
      expect(rpc.getLogs).toHaveBeenCalledTimes(1);
      expect(await rpc.store.load()).toBeUndefined();
    },
  );
});
