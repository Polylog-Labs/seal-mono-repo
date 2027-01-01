import { expect, it, vi } from "vitest";
import {
  keccak256,
  toBeHex,
  ZeroAddress,
  type Log,
  type Provider,
} from "ethers";
import { POOL_MARGIN } from "@seal-pool/sdk/stark";
import {
  openingPages,
  unusedController,
  type OpeningHistory,
} from "./openings";

it("skips wallet history only for an explicit zero revision at the requested block", async () => {
  const call = vi
    .fn()
    .mockResolvedValueOnce(toBeHex(0, 32))
    .mockResolvedValueOnce(toBeHex(1, 32))
    .mockResolvedValueOnce("0x")
    .mockRejectedValueOnce(new Error("unsupported"));
  const check = () =>
    unusedController(
      { call } as unknown as Provider,
      ZeroAddress,
      ZeroAddress,
      75,
    );
  expect(await check()).toBe(true);
  expect(call).toHaveBeenCalledWith(expect.objectContaining({ blockTag: 75 }));
  expect(await check()).toBe(false);
  expect(await check()).toBe(false);
  expect(await check()).toBe(false);
});

const code = "0x6000";
const poolTopic = POOL_MARGIN.getEvent("PositionOpened")!.topicHash;

function provider(chainId = 1n) {
  const history: OpeningHistory = new Map();
  const getBlock = vi.fn(async (height: number) => ({
    hash: "block-" + height,
  }));
  const getLogs = vi.fn(
    async ({ fromBlock }: { fromBlock: number; toBlock: number }) =>
      [{ blockNumber: fromBlock }] as Log[],
  );
  const getCode = vi.fn(async () => code);
  const getTransactionCount = vi.fn(async () => 2);
  const rpc = {
    getBlock,
    getLogs,
    getCode,
    getTransactionCount,
  } as unknown as Provider;
  async function scan(
    end: number,
    signal?: AbortSignal,
    topics: string[] = [],
    poolAdapterHash?: string,
  ) {
    const blocks: number[] = [];
    for await (const logs of openingPages(
      rpc,
      { address: ZeroAddress, topics },
      10,
      end,
      { chainId, signal, history, poolAdapterHash },
    ))
      for (const log of logs) blocks.push(log.blockNumber);
    return blocks;
  }
  const pool = (end: number) =>
    scan(end, undefined, [poolTopic], keccak256(code));
  return {
    scan,
    pool,
    history,
    getBlock,
    getLogs,
    getCode,
    getTransactionCount,
  };
}

function opening(blockNumber: number) {
  return {
    blockNumber,
    topics: [poolTopic, toBeHex(blockNumber, 32)],
  } as unknown as Log;
}

it("confirms an unused pool at the requested block and scans the next suffix for new positions", async () => {
  const { pool, getTransactionCount, getCode, getLogs } = provider();
  expect(await pool(30_000)).toEqual([]);
  expect(getCode).toHaveBeenCalledWith(ZeroAddress, 30_000);
  expect(getTransactionCount).toHaveBeenCalledWith(ZeroAddress, 30_000);
  expect(getLogs).not.toHaveBeenCalled();
  getLogs.mockResolvedValueOnce([opening(30_001)]);
  expect(await pool(30_002)).toEqual([30_001]);
  expect(getLogs).toHaveBeenCalledWith(
    expect.objectContaining({ fromBlock: 30_001, toBlock: 30_002 }),
  );
  expect(getTransactionCount).toHaveBeenCalledOnce();
});

it("finds all public Base openings in the latest page and reuses them on refresh", async () => {
  const { pool, getTransactionCount, getLogs } = provider(8453n);
  getTransactionCount.mockResolvedValue(4);
  getLogs.mockResolvedValueOnce([opening(950_001), opening(1_000_000)]);
  expect(await pool(1_000_000)).toEqual([950_001, 1_000_000]);
  expect(await pool(1_000_000)).toEqual([950_001, 1_000_000]);
  expect(getLogs).toHaveBeenCalledOnce();
  expect(getLogs).toHaveBeenCalledWith(
    expect.objectContaining({ fromBlock: 950_001, toBlock: 1_000_000 }),
  );
});

it("continues back to the first block across empty and reduced pages when more openings exist", async () => {
  const { pool, getTransactionCount, getLogs } = provider(8453n);
  getTransactionCount.mockResolvedValue(4);
  getLogs.mockImplementation(async ({ fromBlock, toBlock }) => {
    if (toBlock - fromBlock >= 10_000)
      throw new Error("block range limit: maximum of 10000 blocks");
    return [10, 52_000]
      .filter((n) => n >= fromBlock && n <= toBlock)
      .map(opening);
  });
  expect(await pool(52_000)).toEqual([52_000, 10]);
  expect(getLogs.mock.calls[1][0]).toMatchObject({
    fromBlock: 42_001,
    toBlock: 52_000,
  });
});

it("falls back to complete forward history without a trusted opening count or header", async () => {
  for (const reason of [
    "wrong bytecode",
    "unsupported",
    "missing header",
    "invalid nonce",
    "filtered",
  ]) {
    const { scan, pool, getCode, getTransactionCount, getBlock } = provider();
    if (reason === "wrong bytecode") getCode.mockResolvedValue("0x00");
    if (reason === "unsupported")
      getTransactionCount.mockRejectedValue(new Error("unsupported"));
    if (reason === "invalid nonce") getTransactionCount.mockResolvedValue(1);
    if (reason === "missing header")
      getBlock.mockRejectedValue(new Error("offline"));
    const blocks =
      reason === "filtered"
        ? await scan(
            4000,
            undefined,
            [poolTopic, "controller"],
            keccak256(code),
          )
        : await pool(4000);
    expect(blocks, reason).toEqual([10, 1510, 3010]);
  }
});

it("rejects missing or duplicate pool openings and never checkpoints them", async () => {
  const { pool, getTransactionCount, getLogs, history } = provider();
  getTransactionCount.mockResolvedValue(4);
  getLogs.mockResolvedValue([]).mockResolvedValueOnce([opening(4000)]);
  await expect(pool(4000)).rejects.toThrow("Incomplete margin opening history");
  expect(history.size).toBe(0);
  getLogs.mockResolvedValueOnce([opening(4000), opening(4000)]);
  await expect(pool(4000)).rejects.toThrow(
    "Inconsistent margin opening history",
  );
  expect(history.size).toBe(0);
});

it("requires the same canonical head even when there were no openings to fetch", async () => {
  const { pool, getBlock, history } = provider();
  getBlock.mockResolvedValueOnce({ hash: "old" });
  await expect(pool(4000)).rejects.toThrow("Margin history changed");
  getBlock
    .mockResolvedValueOnce({ hash: "canonical" })
    .mockRejectedValueOnce(new Error("offline"));
  await expect(pool(4000)).rejects.toThrow("Margin history changed");
  expect(history.size).toBe(0);
});

it("replays public openings and queries only the next inclusive range for the same filter", async () => {
  const { scan, getLogs } = provider();
  expect(await scan(16)).toEqual([10]);
  expect(await scan(16)).toEqual([10]);
  expect(getLogs).toHaveBeenCalledTimes(1);
  expect(await scan(21)).toEqual([10, 17]);
  expect(getLogs).toHaveBeenLastCalledWith(
    expect.objectContaining({ fromBlock: 17, toBlock: 21 }),
  );
  expect(await scan(27, undefined, ["other"])).toEqual([10]);
  expect(await scan(27)).toEqual([10, 17, 22]);
});

it("keeps Ethereum requests within the archive gateway limit", async () => {
  const { scan, getLogs } = provider();
  expect(await scan(3519)).toEqual([10, 1510, 3010]);
  expect(getLogs).toHaveBeenLastCalledWith(
    expect.objectContaining({ fromBlock: 3010, toBlock: 3519 }),
  );
});

it("bounds concurrency on Base and covers every block after a provider lowers its limit", async () => {
  const { scan, getLogs } = provider(8453n);
  let inFlight = 0;
  let peak = 0;
  getLogs.mockImplementation(async ({ fromBlock, toBlock }) => {
    const limit = fromBlock < 18 ? 4 : 2;
    if (toBlock - fromBlock + 1 > limit)
      throw new Error("block range limit: maximum of " + limit + " blocks");
    peak = Math.max(peak, ++inFlight);
    await Promise.resolve();
    inFlight--;
    return Array.from(
      { length: toBlock - fromBlock + 1 },
      (_, i) => ({ blockNumber: fromBlock + i }) as Log,
    );
  });
  const blocks = await scan(35);
  expect(blocks).toEqual(Array.from({ length: 26 }, (_, i) => 10 + i));
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(3);
  expect(await scan(36)).toEqual([...blocks, 36]);
});

it("discards the prefix on a rollback, reorg or missing block", async () => {
  const { scan, getBlock } = provider();
  await scan(16);
  expect(await scan(15)).toEqual([10]);
  getBlock.mockImplementation(async (n) => ({ hash: "new-" + n }));
  expect(await scan(22)).toEqual([10]);
  getBlock.mockImplementation(async (n) => {
    if (n === 22) throw new Error("unavailable");
    return { hash: "new-" + n };
  });
  expect(await scan(31)).toEqual([10]);
});

it("cannot cache a partial or reorganized scan", async () => {
  const { scan, history, getBlock, getLogs } = provider();
  getBlock.mockResolvedValueOnce({ hash: "old" });
  await expect(scan(12)).rejects.toThrow("Margin history changed");
  expect(history.size).toBe(0);
  getLogs.mockRejectedValueOnce(new Error("offline"));
  await expect(scan(12)).rejects.toThrow("offline");
  expect(history.size).toBe(0);
  expect(await scan(15)).toEqual([10]);
});

it("stops an obsolete scan after an empty page without advancing its checkpoint", async () => {
  const { scan, history, getLogs } = provider();
  const controller = new AbortController();
  getLogs.mockImplementationOnce(async () => {
    controller.abort();
    return [];
  });
  await expect(scan(200_000, controller.signal)).rejects.toMatchObject({
    name: "AbortError",
  });
  expect(getLogs).toHaveBeenCalledTimes(1);
  expect(history.size).toBe(0);
});
