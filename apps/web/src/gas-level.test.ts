import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import {
  CHUNK,
  GAS_SAMPLES_KEY,
  WINDOW_BLOCKS,
  clearGasLevels,
  currentGasLevel,
  gasLevel,
  gweiText,
  highGas,
  historyFees,
  joined,
  median,
  readGasLevel,
  wanted,
  windowed,
  type GasLevel,
} from "./gas-level";
import { GasLevelNotice } from "./components/GasLevelNotice";

const GWEI = 1_000_000_000n;
const hex = (value: number | bigint) => `0x${value.toString(16)}`;
const level = (price: bigint, median: bigint): GasLevel => ({
  priceWei: price,
  medianWei: median,
  samples: 7200,
});

/**
 * A mainnet RPC at `head` whose block `b` has base fee `fee(b)` and whose recent blocks tip
 * `tip`. Records each `eth_feeHistory` of the long series as [newest, count].
 */
function mainnet(
  head: number,
  fee: (block: number) => number,
  tip = 1_000_000_000,
  refuse = (_newest: number) => false,
) {
  const series: [number, number][] = [];
  const answer = (call: { id: number; method: string; params: unknown[] }) => {
    const result = (value: unknown) => ({
      jsonrpc: "2.0",
      id: call.id,
      result: value,
    });
    switch (call.method) {
      case "eth_chainId":
        return result("0x1");
      case "eth_getBlockByNumber":
        return result({
          number: hex(head),
          timestamp: hex(Math.floor(Date.now() / 1000)),
        });
      case "eth_maxPriorityFeePerGas":
        return result(hex(tip));
      case "eth_feeHistory": {
        const [count, newest, percentiles] = call.params as [
          string,
          string,
          number[],
        ];
        const last = newest === "latest" ? head : Number(newest);
        const blocks = Number(count);
        if (percentiles.length === 0) {
          series.push([last, blocks]);
          if (refuse(last))
            return { jsonrpc: "2.0", id: call.id, error: { code: -32000 } };
        }
        const oldest = last - blocks + 1;
        return result({
          oldestBlock: hex(oldest),
          baseFeePerGas: Array.from({ length: blocks + 1 }, (_, i) =>
            hex(fee(oldest + i)),
          ),
          gasUsedRatio: Array(blocks).fill(0.5),
          ...(percentiles.length
            ? { reward: Array(blocks).fill([hex(tip)]) }
            : {}),
        });
      }
    }
    return { jsonrpc: "2.0", id: call.id, error: { code: -32601 } };
  };
  const fetcher = (async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    return new Response(
      JSON.stringify(Array.isArray(body) ? body.map(answer) : answer(body)),
    );
  }) as typeof fetch;
  return { fetcher, series };
}

const storage = new Map<string, string>();
beforeEach(() => {
  storage.clear();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
    removeItem: (k: string) => storage.delete(k),
    clear: () => storage.clear(),
  });
});
afterEach(() => {
  clearGasLevels();
  vi.unstubAllGlobals();
});

describe("gas median", () => {
  it("takes the upper median of odd and even counts", () => {
    expect(median([])).toBeUndefined();
    expect(median([6, 3, 12])).toBe(6);
    expect(median([6, 3, 12, 4])).toBe(6);
  });

  it("reads the day newest first, in chunks of at most 1024 blocks", () => {
    const reads = wanted(undefined, 20_000);
    expect(reads[0]).toEqual([20_000, CHUNK]);
    expect(reads.reduce((all, [, count]) => all + count, 0)).toBe(
      WINDOW_BLOCKS,
    );
    expect(reads.every(([, count]) => count <= CHUNK)).toBe(true);
    expect(reads.at(-1)).toEqual([
      20_000 - 7 * CHUNK,
      WINDOW_BLOCKS - 7 * CHUNK,
    ]);
  });

  it("then only the new blocks, and the older ones it still lacks", () => {
    // 12,801..20,000 held; the head moved 2,500 blocks.
    const held = { from: 12_801, fees: Array(WINDOW_BLOCKS).fill(1) };
    const now = windowed(held, 22_500)!;
    expect(now.from).toBe(15_301);
    expect(now.fees).toHaveLength(4700);
    expect(wanted(now, 22_500)).toEqual([
      [21_024, CHUNK],
      [22_048, CHUNK],
      [22_500, 452],
    ]);
    // Nothing held is in a window far ahead.
    expect(windowed(held, 40_000)).toBeUndefined();
    // An RPC a block behind keeps what it has seen.
    expect(windowed(held, 19_999)!.fees).toHaveLength(WINDOW_BLOCKS - 1);
  });

  it("joins touching runs and drops a run that does not touch", () => {
    const older = { from: 10, fees: [1, 2, 3] };
    expect(joined(older, { from: 13, fees: [4, 5] })).toEqual({
      from: 10,
      fees: [1, 2, 3, 4, 5],
    });
    expect(joined(older, { from: 7, fees: [7, 8, 9] })).toEqual({
      from: 7,
      fees: [7, 8, 9, 1, 2, 3],
    });
    expect(joined(older, { from: 20, fees: [6] })).toEqual({
      from: 20,
      fees: [6],
    });
  });

  it("refuses a history that ends elsewhere or is malformed", () => {
    const history = {
      oldestBlock: "0xa",
      baseFeePerGas: ["0x1", "0x2", "0x3"],
    };
    expect(historyFees(history, 11)).toEqual({ from: 10, fees: [1, 2] });
    expect(() => historyFees(history, 12)).toThrow();
    expect(() => historyFees({ oldestBlock: "0xa" }, 11)).toThrow();
    expect(() =>
      historyFees({ ...history, baseFeePerGas: ["0x1", "1", "0x3"] }, 11),
    ).toThrow();
  });

  it("gives no median under an hour of blocks", () => {
    const samples = (count: number) => ({
      from: 1,
      fees: Array(count).fill(9),
    });
    expect(gasLevel(10n, 1n, samples(299))).toBeUndefined();
    expect(gasLevel(10n, 1n, samples(300))).toEqual({
      priceWei: 10n,
      medianWei: 10n,
      samples: 300,
    });
  });
});

describe("gas level", () => {
  it("is high only above 120% of its median", () => {
    expect(highGas(undefined)).toBeUndefined();
    expect(highGas(level(12n * GWEI, 10n * GWEI))).toBeUndefined();
    expect(highGas(level(9n * GWEI, 10n * GWEI))).toBeUndefined();
    expect(highGas(level(12n * GWEI + 1n, 10n * GWEI))).toEqual({
      percent: 20,
      gwei: "12",
      median: "10",
    });
    expect(highGas(level(12_400_000_000n, 9_100_000_000n))).toEqual({
      percent: 36,
      gwei: "12",
      median: "9.1",
    });
    // Mainnet's gas is often under a gwei.
    expect(highGas(level(421_000_000n, 310_000_000n))).toEqual({
      percent: 35,
      gwei: "0.42",
      median: "0.31",
    });
  });

  it("formats gwei to two significant digits, whole from 10", () => {
    expect(gweiText(123_456_000_000n)).toBe("123");
    expect(gweiText(12_600_000_000n)).toBe("13");
    expect(gweiText(9_140_000_000n)).toBe("9.1");
    expect(gweiText(41_234_567n)).toBe("0.041");
  });

  it("says so in one line, and nothing within 20%", () => {
    expect(
      renderToStaticMarkup(
        createElement(GasLevelNotice, {
          level: level(12_400_000_000n, 9_100_000_000n),
        }),
      ),
    ).toContain(
      "Gas is high: 36% above its 24-hour median (12 gwei vs 9.1 gwei).",
    );
    expect(
      renderToStaticMarkup(
        createElement(GasLevelNotice, { level: level(11n * GWEI, 10n * GWEI) }),
      ),
    ).toBe("");
  });

  it("reads the day once, caches it, and then reads only new blocks", async () => {
    // Base fees 1 gwei for the day, then 2 gwei over the last 100 blocks.
    const fee = (block: number) => (block > 19_900 ? 2e9 : 1e9);
    const first = mainnet(20_000, fee);
    const now = await readGasLevel("https://rpc.example", first.fetcher);
    // The price is the next base fee (2 gwei) plus the 1 gwei tip; the median 1 + 1.
    expect(now).toEqual({
      priceWei: 3n * GWEI,
      medianWei: 2n * GWEI,
      samples: WINDOW_BLOCKS,
    });
    expect(highGas(now)?.percent).toBe(50);
    expect(first.series).toHaveLength(8);
    expect(first.series.every(([, count]) => count <= CHUNK)).toBe(true);
    const cached = JSON.parse(localStorage.getItem(GAS_SAMPLES_KEY)!);
    expect(cached.from).toBe(20_000 - WINDOW_BLOCKS + 1);
    expect(cached.fees).toHaveLength(WINDOW_BLOCKS);
    // Five blocks later: one read of the five new blocks.
    const later = mainnet(20_005, fee);
    await readGasLevel("https://rpc.example", later.fetcher);
    expect(later.series).toEqual([[20_005, 5]]);
  });

  it("keeps what it read before a refused chunk, and shows nothing without an hour", async () => {
    const refusing = mainnet(
      20_000,
      () => 1e9,
      0,
      (newest) => newest < 20_000,
    );
    const now = await readGasLevel("https://rpc.example", refusing.fetcher);
    // Only the newest 1,024 blocks came back: an hour and more, so a median.
    expect(now?.samples).toBe(CHUNK);
    const none = mainnet(
      30_000,
      () => 1e9,
      0,
      () => true,
    );
    clearGasLevels();
    localStorage.clear();
    expect(
      await readGasLevel("https://rpc.example", none.fetcher),
    ).toBeUndefined();
  });

  it("shows nothing when the RPC fails", async () => {
    const failing = (async () => {
      throw new TypeError("Failed to fetch");
    }) as typeof fetch;
    expect(
      await currentGasLevel("https://rpc.example", failing),
    ).toBeUndefined();
  });
});
