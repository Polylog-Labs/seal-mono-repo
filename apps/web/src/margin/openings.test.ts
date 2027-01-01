import { expect, it, vi } from "vitest";
import { toBeHex, ZeroAddress, type Log, type Provider } from "ethers";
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

function provider(chainId = 1n) {
  const history: OpeningHistory = new Map();
  const getBlock = vi.fn(async (height: number) => ({
    hash: "block-" + height,
  }));
  const getLogs = vi.fn(
    async ({ fromBlock }: { fromBlock: number; toBlock: number }) =>
      [{ blockNumber: fromBlock }] as Log[],
  );
  const rpc = { getBlock, getLogs } as unknown as Provider;
  async function scan(
    end: number,
    signal?: AbortSignal,
    topics: string[] = [],
  ) {
    const blocks: number[] = [];
    for await (const logs of openingPages(
      rpc,
      { address: ZeroAddress, topics },
      10,
      end,
      { chainId, signal, history },
    ))
      for (const log of logs) blocks.push(log.blockNumber);
    return blocks;
  }
  return { scan, history, getBlock, getLogs };
}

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
