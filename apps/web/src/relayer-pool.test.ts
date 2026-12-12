import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import sepolia from "../test-support/sepolia-config.json";
import measuredGas from "../../../config/measured-gas.json";
import type { Config } from "./types";
import { onionRelayerCatalog, validateConfig } from "./config";
import { saveRelayerUrl, withCustomRelayer } from "./relayer-preferences";
import { priceRows } from "./gas-station/gas-station";
import {
  GOOD_SCORE_MARGIN,
  MissingCostError,
  NoRelayerError,
  QUOTE_SUBSET,
  STALL_COOLDOWN_MS,
  benched,
  fanOutFirst,
  quoteSubset,
  referenceFee,
  OverpricedQuoteError,
  RelayStalledError,
  addUserRelayer,
  checkQuoteNetworkCost,
  chooseRelayer,
  fanOut,
  forgetRelayerHealth,
  healthyRelayers,
  measuredRelayedGas,
  networkCostCeiling,
  MIN_CEILING_GAS_PRICE_WEI,
  OFF_SCHEDULE_GAS,
  nextStats,
  quoteFromPool,
  raceOutcomes,
  readRelayerStats,
  recordRelayer,
  readRelayerInfo,
  relayerEndpoints,
  relayerScore,
  removeUserRelayer,
  savedUserRelayers,
  withRelayFailover,
  type InFlightRecord,
  type RelayerInfo,
} from "./relayer-pool";
import { UNSOUND_XWING_KEY, testXWingKey } from "../test-support/xwing-key";

// The test deployment pins its relayer's key; these relayers announce their own.
const { relayerSubmissionKey: _pinned, ...base } = validateConfig(
  sepolia,
) as Config;
const A = "https://a.example";
const B = "https://b.example";
const C = "https://c.example";
const config = { ...base, relayerUrl: A, relayers: [A, B] } as Config;
const keyOf = (url: string) =>
  testXWingKey(url === A ? "aa" : url === B ? "bb" : "cc");
const info = (url: string, overrides: Record<string, unknown> = {}) => ({
  transport: "private-queue",
  mode: "profitable",
  chainId: String(config.chainId),
  pool: config.pool,
  submissionKey: keyOf(url),
  operations: ["withdraw", "transfer", "unwrap"],
  transferDelivery: "archive",
  ...overrides,
});

let storage: Map<string, string>;
let infos: Record<string, Record<string, unknown> | "down">;
const network = vi.fn(async (input: RequestInfo | URL) => {
  const url = new URL(String(input));
  const answer = infos[url.origin];
  if (!answer || answer === "down") throw new TypeError("Failed to fetch");
  return Response.json(answer);
}) as unknown as typeof fetch;

beforeEach(() => {
  storage = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  infos = { [A]: info(A), [B]: info(B), [C]: info(C) };
  forgetRelayerHealth();
  vi.mocked(network).mockClear();
});
afterEach(() => vi.unstubAllGlobals());

describe("the relayer list", () => {
  it("is the deployment's relayers, relayerUrl first, then the user's, deduplicated", () => {
    // The pinned key belongs to relayerUrl alone.
    const pinned = { ...config, relayerSubmissionKey: keyOf(A) };
    expect(relayerEndpoints(pinned)).toEqual([
      { url: A, source: "deployment", pinnedKey: keyOf(A) },
      { url: B, source: "deployment" },
    ]);
    addUserRelayer(config, `${C}/`);
    expect(() => addUserRelayer(config, B)).toThrow("already");
    expect(() => addUserRelayer(config, "http://d.example")).toThrow("HTTPS");
    expect(savedUserRelayers(config)).toEqual([C]);
    expect(relayerEndpoints(config).map((e) => [e.url, e.source])).toEqual([
      [A, "deployment"],
      [B, "deployment"],
      [C, "user"],
    ]);
    removeUserRelayer(config, C);
    expect(relayerEndpoints(config)).toHaveLength(2);
    // Saved per chain and pool.
    addUserRelayer(config, C);
    expect(savedUserRelayers({ ...config, chainId: 1 })).toEqual([]);
  });

  it("refuses a relayer list that repeats one or names a bad origin", () => {
    // relayerUrl need not lead it, or be in it at all: a mirror or the user may replace it.
    expect(validateConfig({ ...config, relayers: [B, A] }).relayers).toEqual([
      B,
      A,
    ]);
    expect(validateConfig({ ...config, relayers: [B] }).relayers).toEqual([B]);
    expect(() => validateConfig({ ...config, relayers: [A, A] })).toThrow();
    expect(() =>
      validateConfig({ ...config, relayers: [A, "http://b.example"] }),
    ).toThrow("Invalid relayer list");
    expect(() =>
      validateConfig({ ...config, relayers: [A, `${B}/relay`] }),
    ).toThrow("Invalid relayer list");
    expect(validateConfig(config).relayers).toEqual([A, B]);
  });

  it("uses only relayers whose /relay/info matches this deployment", async () => {
    infos[B] = info(B, { pool: `0x${"12".repeat(20)}` });
    addUserRelayer(config, C);
    infos[C] = "down";
    const healthy = await healthyRelayers(config, { request: network });
    expect(healthy.map((r) => r.url)).toEqual([A]);
    // A pinned key that no longer matches is not used either.
    forgetRelayerHealth();
    infos[B] = info(B);
    const pinned = { ...config, relayerSubmissionKey: keyOf(C) };
    expect(
      (await healthyRelayers(pinned, { request: network })).map((r) => r.url),
    ).toEqual([B]);
    // Cached: a second round reads /relay/info no more.
    const calls = vi.mocked(network).mock.calls.length;
    await healthyRelayers(pinned, { request: network });
    expect(vi.mocked(network).mock.calls.length).toBe(calls);
  });

  it("leaves out a relayer whose key is not sound", async () => {
    infos[A] = info(A, { submissionKey: UNSOUND_XWING_KEY });
    await expect(
      readRelayerInfo(
        config,
        { url: A, source: "deployment" },
        { request: network },
      ),
    ).rejects.toMatchObject({ problem: "invalid" });
    await expect(
      readRelayerInfo(
        config,
        { url: B, source: "deployment" },
        { request: network },
      ),
    ).resolves.toMatchObject({ submissionKey: keyOf(B) });
  });
});

describe("scores", () => {
  const stats = (s: Partial<ReturnType<typeof nextStats>>) => ({
    ...nextStats(undefined, { kind: "failure" }, 1),
    failures: 0,
    ...s,
  });

  it("ranks on fee first, then reliability and speed", () => {
    const cheap = relayerScore(100n, 100n, undefined, 200);
    const dear = relayerScore(130n, 100n, undefined, 200);
    expect(cheap).toBeLessThan(dear);
    // The same fee from a relayer that stalls half the time scores far worse.
    const stalling = relayerScore(
      100n,
      100n,
      stats({ broadcasts: 2, stalls: 2, quotes: 4 }),
      200,
    );
    expect(stalling).toBeGreaterThan(dear);
    // A slow quote or slow broadcast costs a little, not more than a 30% fee gap.
    const slow = relayerScore(
      100n,
      100n,
      stats({ quotes: 5, broadcasts: 5, broadcastMs: 20_000 }),
      2_000,
    );
    expect(slow).toBeGreaterThan(cheap);
    expect(slow).toBeLessThan(dear);
    // Refusals count like stalls.
    expect(
      relayerScore(100n, 100n, stats({ refusals: 3, broadcasts: 1 }), 200),
    ).toBeGreaterThan(dear);
  });

  it("chooses at random among the good quotes only", () => {
    const quotes = [
      { url: A, score: 1 },
      { url: B, score: 1 + GOOD_SCORE_MARGIN / 2 },
      { url: C, score: 1.5 },
    ];
    const picks = new Set(
      [0, 0.3, 0.6, 0.99].map((r) => chooseRelayer(quotes, () => r)!.url),
    );
    expect(picks).toEqual(new Set([A, B]));
    expect(chooseRelayer([], Math.random)).toBeUndefined();
  });

  it("keeps moving averages and forgets stale history", () => {
    let s = nextStats(undefined, { kind: "quote", latencyMs: 1000 }, 1);
    s = nextStats(s, { kind: "quote", latencyMs: 2000 }, 2);
    expect(s.quotes).toBe(2);
    expect(s.latencyMs).toBeCloseTo(1300);
    s = nextStats(s, { kind: "broadcast", ms: 10_000 }, 3);
    expect(s.broadcastMs).toBe(10_000);
    recordRelayer(config, A, { kind: "stall" }, 1000);
    expect(readRelayerStats(config, 2000)[A].stalls).toBe(1);
    expect(readRelayerStats(config, 1000 + 15 * 24 * 3600_000)).toEqual({});
  });
});

describe("the fee cross-check", () => {
  const gas = measuredRelayedGas("withdraw")!;
  const price = 10_000_000_000n; // 10 gwei, this app's reading
  const quote = (executionWei: bigint) => ({
    operation: "withdraw",
    networkCost: { executionWei: executionWei.toString(), l1DataWei: "0" },
  });

  it("uses the shipped gas measurements, with room for real tokens", () => {
    const withdrawal = measuredGas.measurements.find((row) => row.id === "withdraw-2-relayed")!;
    expect(gas).toBe(withdrawal.gas);
    expect(measuredRelayedGas("withdraw", 1)).toBe(withdrawal.gas);
    expect(measuredRelayedGas("transfer", 1)).toBeLessThan(measuredRelayedGas("transfer", 2)!);
    // The ceiling still covers the measurement with real tokens, Aave and a deeper tree.
    expect(networkCostCeiling(gas, price)).toBeGreaterThan(
      BigInt(gas) * price * 2n,
    );
    expect(measuredRelayedGas("unwrap")).toBeGreaterThan(gas);
    expect(measuredRelayedGas("no-such-operation")).toBeUndefined();
    expect(networkCostCeiling(1_000_000, price)).toBe(30_000_000_000_000_000n);
  });

  it("on Sepolia bounds gas by the protocol cap, not mainnet measurements, and still checks the price", () => {
    const SEPOLIA = 11155111;
    // The Sepolia relayer quotes a transfer at its 10M budget plus a 1.25M claim share, with
    // headroom, at its price P. With the app reading the same P, the quote passes at any P.
    const transfer = (price: bigint) => ({
      operation: "transfer",
      networkCost: {
        executionWei: String((11_250_000n * price * 1125n) / 1000n),
        l1DataWei: "0",
      },
    });
    for (const price of [15n, 50_000_013n, 2_000_000_000n, 40_000_000_000n])
      expect(checkQuoteNetworkCost(A, transfer(price), price, 2, SEPOLIA)).toBe(
        true,
      );
    // A relayer charging ten times the app's price is refused.
    const gwei2 = 2_000_000_000n;
    expect(() =>
      checkQuoteNetworkCost(A, transfer(gwei2 * 10n), gwei2, 2, SEPOLIA),
    ).toThrow(OverpricedQuoteError);
    // On mainnet (or a local fork) the measured gas still decides.
    expect(() =>
      checkQuoteNetworkCost(A, transfer(10n * gwei2), gwei2, 2, 1),
    ).toThrow(OverpricedQuoteError);
  });

  it("uses the minimum network gas price when the network tip is tiny", () => {
    expect(networkCostCeiling(gas, 15n)).toBe(networkCostCeiling(gas, MIN_CEILING_GAS_PRICE_WEI));
    expect(checkQuoteNetworkCost(A, quote(networkCostCeiling(gas, 15n)), 15n)).toBe(true);
    expect(() => checkQuoteNetworkCost(A, quote(networkCostCeiling(gas, 15n) + 1n), 15n)).toThrow(OverpricedQuoteError);
  });

  it("passes a fair network cost, refuses an inflated one, and skips what it can't check", () => {
    expect(checkQuoteNetworkCost(A, quote(BigInt(gas) * price), price)).toBe(
      true,
    );
    // Prices move between reads: twice this app's price with half again the gas still passes.
    expect(
      checkQuoteNetworkCost(A, quote(networkCostCeiling(gas, price)), price),
    ).toBe(true);
    expect(() =>
      checkQuoteNetworkCost(
        A,
        quote(networkCostCeiling(gas, price) + 1n),
        price,
      ),
    ).toThrow(OverpricedQuoteError);
    expect(checkQuoteNetworkCost(A, quote(10n ** 30n), undefined)).toBe(false);
    // A quote that discloses no network cost fails the check outright.
    expect(() =>
      checkQuoteNetworkCost(A, { operation: "withdraw" }, price),
    ).toThrow(MissingCostError);
    expect(() =>
      checkQuoteNetworkCost(A, { operation: "withdraw" }, undefined),
    ).toThrow(MissingCostError);
  });

  it("passes every relayer quote the Gas Station prices, allowance and claim share included", () => {
    // What a relayer discloses for each row at this app's own price: its measured gas 15% up,
    // and the fee note's claim share in `executionWei`.
    const rows = priceRows({
      ethereum: { block: 1, baseFee: price, priorityFee: 0n, price },
      token: { symbol: "WETH", decimals: 18 },
      markup: () => 1000,
    });
    const checked = new Set<string>();
    for (const { relay } of rows) {
      if (!relay?.ethereum) continue;
      const { executionWei, claimWei } = relay.ethereum;
      const disclosed = {
        operation: relay.operation,
        networkCost: {
          executionWei: String(executionWei + claimWei),
          l1DataWei: "0",
        },
      };
      expect(checkQuoteNetworkCost(A, disclosed, price, undefined, 1)).toBe(
        true,
      );
      checked.add(relay.operation);
    }
    expect(checked).toEqual(new Set(["transfer", "withdraw", "convert"]));
  });

  it("bounds a conversion against the more expensive fork receipt for either note count", () => {
    const forms = measuredGas.measurements.filter(
      (row) => row.operation === "convert" && row.relayed,
    );
    expect(forms).toHaveLength(2);
    const larger = Math.max(...forms.map((row) => row.gas));
    const cap = networkCostCeiling(larger, price);
    const check = (execution: bigint, notes: number) =>
      checkQuoteNetworkCost(
        A,
        { ...quote(execution), operation: "convert" },
        price,
        notes,
        1,
      );
    for (const notes of [1, 2]) {
      expect(measuredRelayedGas("convert", notes)).toBe(larger);
      expect(check(cap, notes)).toBe(true);
      expect(() => check(cap + 1n, notes)).toThrow(OverpricedQuoteError);
    }
  });

  it("drops an overpriced quote from the round and records it", async () => {
    addUserRelayer(config, C);
    const fair = BigInt(gas) * price;
    const ask = async (relayer: RelayerInfo) => ({
      fee: relayer.url === C ? "1" : "100",
      operation: "withdraw",
      // C is cheapest on fee but claims a network cost far above the app's reading: on this
      // Sepolia deployment, three times the protocol's gas bound at the app's price.
      networkCost: {
        executionWei: (relayer.url === C
          ? BigInt(OFF_SCHEDULE_GAS) * price * 3n
          : fair
        ).toString(),
        l1DataWei: "0",
      },
    });
    const { chosen, all } = await quoteFromPool(config, {
      operation: "withdraw",
      ask,
      gasPrice: async () => price,
      request: network,
      random: () => 0,
    });
    expect(all.map((q) => q.relayer.url).sort()).toEqual([A, B]);
    expect([A, B]).toContain(chosen.relayer.url);
    expect(readRelayerStats(config)[C].failures).toBe(1);
  });

  it("asks every healthy relayer at once and leaves out excluded ones", async () => {
    const asked: string[] = [];
    await quoteFromPool(config, {
      operation: "withdraw",
      ask: async (relayer) => {
        asked.push(relayer.url);
        return {
          fee: "5",
          operation: "withdraw",
          networkCost: { executionWei: "1", l1DataWei: "0" },
        };
      },
      exclude: [A],
      request: network,
    });
    expect(asked).toEqual([B]);
    await expect(
      quoteFromPool(config, {
        operation: "withdraw",
        ask: async () => ({
          fee: "5",
          operation: "withdraw",
          networkCost: { executionWei: "1", l1DataWei: "0" },
        }),
        exclude: [A, B],
        request: network,
      }),
    ).rejects.toThrow(NoRelayerError);
    // A relayer that doesn't offer the operation is not asked.
    infos[B] = info(B, { operations: ["transfer"] });
    forgetRelayerHealth();
    asked.length = 0;
    await quoteFromPool(config, {
      operation: "withdraw",
      ask: async (relayer) => {
        asked.push(relayer.url);
        return {
          fee: "5",
          operation: "withdraw",
          networkCost: { executionWei: "1", l1DataWei: "0" },
        };
      },
      request: network,
    });
    expect(asked).toEqual([A]);
  });
});

it("leaves a relayer that quotes too slowly out of the round", async () => {
  const { all } = await quoteFromPool(config, {
    operation: "withdraw",
    ask: (relayer) =>
      relayer.url === A
        ? new Promise<never>(() => {})
        : Promise.resolve({
            fee: "5",
            operation: "withdraw",
            networkCost: { executionWei: "1", l1DataWei: "0" },
          }),
    timeoutMs: 20,
    request: network,
  });
  expect(all.map((q) => q.relayer.url)).toEqual([B]);
  expect(readRelayerStats(config)[A].failures).toBe(1);
});

describe("fan-out", () => {
  it("writes to every healthy relayer and succeeds when one took it", async () => {
    addUserRelayer(config, C);
    infos[C] = "down";
    const written: string[] = [];
    const result = await fanOut(
      config,
      async (relayer) => {
        written.push(relayer.url);
        if (relayer.url === B) throw new Error("busy");
        return relayer.url;
      },
      { request: network },
    );
    expect(written.sort()).toEqual([A, B]);
    expect(result.results).toEqual([{ url: A, value: A }]);
    expect(result.failed).toEqual([B]);
    await expect(
      fanOut(config, async () => Promise.reject(new Error("full")), {
        request: network,
      }),
    ).rejects.toThrow("full");
  });
});

describe("re-proving after a stall", () => {
  const record = (id: string, overrides: Partial<InFlightRecord> = {}) =>
    ({
      id,
      relayer: A,
      operation: "withdraw",
      deadline: 2000,
      accountNullifier: "7",
      nextAccount: `next-${id}`,
      state: "submitted",
      ...overrides,
    }) as InFlightRecord;

  it("decides the race from the account's own checkpoint: the first spend wins", () => {
    const stalled = record("old", { state: "replaced", replacedBy: "new" });
    const reproof = record("new", { relayer: B });
    // Neither landed: both may.
    expect(
      raceOutcomes(
        [stalled, reproof],
        { nullifier: "7", commitment: "c" },
        new Set(),
      ),
    ).toEqual(
      new Map([
        ["old", "open"],
        ["new", "open"],
      ]),
    );
    // The stalled one landed late: its checkpoint is now the account's.
    expect(
      raceOutcomes(
        [stalled, reproof],
        { nullifier: "8", commitment: "next-old" },
        new Set(),
      ),
    ).toEqual(
      new Map([
        ["old", "won"],
        ["new", "lost"],
      ]),
    );
    // The re-proof's transaction confirmed.
    expect(
      raceOutcomes([stalled, reproof], undefined, new Set(["new"])),
    ).toEqual(
      new Map([
        ["old", "lost"],
        ["new", "won"],
      ]),
    );
    // The checkpoint moved on and neither is known to have won: neither can land any more.
    expect(
      raceOutcomes(
        [stalled, reproof],
        { nullifier: "9", commitment: "other" },
        new Set(),
      ),
    ).toEqual(
      new Map([
        ["old", "lost"],
        ["new", "lost"],
      ]),
    );
  });

  it("proves again for the next relayer, spending the same checkpoint", async () => {
    const routes: { exclude: string[]; accountNullifier?: string }[] = [];
    const result = await withRelayFailover(config, async (route) => {
      routes.push(route);
      if (routes.length === 1) throw new RelayStalledError(A, "q1", "7");
      return "sent";
    });
    expect(result).toBe("sent");
    expect(routes).toEqual([
      { exclude: [], accountNullifier: undefined },
      { exclude: [A], accountNullifier: "7" },
    ]);
    expect(readRelayerStats(config)[A].stalls).toBe(1);
  });

  it("releases the stalled record's notes before proving again", async () => {
    const order: string[] = [];
    await withRelayFailover(
      config,
      async ({ exclude }) => {
        order.push(`attempt:${exclude.join(",")}`);
        if (!exclude.length) throw new RelayStalledError(A, "q1", "7");
        return "sent";
      },
      { beforeRetry: async (n) => void order.push(`release:${n}`) },
    );
    expect(order).toEqual(["attempt:", "release:7", `attempt:${A}`]);
  });

  it("falls back to the wallet when every relayer stalled or none is left", async () => {
    const wallet = vi.fn(async (nullifier?: string) => `wallet:${nullifier}`);
    await expect(
      withRelayFailover(
        config,
        async ({ exclude }) => {
          if (exclude.length) throw new NoRelayerError();
          throw new RelayStalledError(A, "q1", "7");
        },
        { wallet },
      ),
    ).resolves.toBe("wallet:7");
    let tries = 0;
    await expect(
      withRelayFailover(
        config,
        async () => {
          tries++;
          throw new RelayStalledError(tries === 1 ? A : B, `q${tries}`, "7");
        },
        { maxRelayers: 2, wallet },
      ),
    ).resolves.toBe("wallet:7");
    expect(tries).toBe(2);
    // Without a wallet, the stall is reported; other errors are never retried.
    await expect(
      withRelayFailover(
        config,
        async () => {
          throw new RelayStalledError(A, "q", "7");
        },
        { maxRelayers: 1 },
      ),
    ).rejects.toThrow(RelayStalledError);
    const run = vi.fn(async () => {
      throw new Error("refused");
    });
    await expect(withRelayFailover(config, run)).rejects.toThrow("refused");
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe("review fixes", () => {
  it("scores against the median: undercutting buys a fair price, not every round", async () => {
    expect(referenceFee([1n, 100n, 105n])).toBe(100n);
    expect(referenceFee([1n, 100n])).toBe(100n);
    // Below the median scores as the median; above it pays its way.
    expect(relayerScore(1n, 100n, undefined, 100)).toBe(
      relayerScore(100n, 100n, undefined, 100),
    );
    expect(relayerScore(150n, 100n, undefined, 100)).toBeGreaterThan(
      relayerScore(100n, 100n, undefined, 100),
    );
    addUserRelayer(config, C);
    const fees: Record<string, string> = { [A]: "1", [B]: "100", [C]: "102" };
    const { all } = await quoteFromPool(config, {
      operation: "withdraw",
      ask: async (relayer) => ({
        fee: fees[relayer.url],
        operation: "withdraw",
        networkCost: { executionWei: "1", l1DataWei: "0" },
      }),
      request: network,
    });
    const best = Math.min(...all.map((q) => q.score));
    const good = all
      .filter((q) => q.score <= best * (1 + GOOD_SCORE_MARGIN))
      .map((q) => q.relayer.url);
    // The undercutter is one good choice among the fair ones, not the only one.
    expect(new Set(good)).toEqual(new Set([A, B, C]));
  });

  it("benches a relayer that stalled recently, unless no other is left", () => {
    const now = 10_000_000;
    const stalled = nextStats(undefined, { kind: "stall" }, now - 1000);
    expect(benched(stalled, now)).toBe(true);
    expect(benched(stalled, now + STALL_COOLDOWN_MS)).toBe(false);
    const list = [{ url: A }, { url: B }];
    const picks = quoteSubset(list, { [A]: stalled }, 3, () => 0, now);
    expect(picks.map((r) => r.url)).toEqual([B]);
    // Everyone benched: still ask rather than give up.
    expect(
      quoteSubset([{ url: A }], { [A]: stalled }, 3, () => 0, now).map(
        (r) => r.url,
      ),
    ).toEqual([A]);
  });

  it("asks a few relayers per action, weighted by their record", () => {
    const many = Array.from({ length: 8 }, (_, i) => ({
      url: `https://r${i}.example`,
    }));
    expect(quoteSubset(many, {}, QUOTE_SUBSET, Math.random)).toHaveLength(
      QUOTE_SUBSET,
    );
    expect(new Set(quoteSubset(many, {}, 3).map((r) => r.url)).size).toBe(3);
    // A relayer with a record of refusals is picked first less often.
    const bad = nextStats(
      nextStats(
        nextStats(undefined, { kind: "refusal" }, 1),
        {
          kind: "refusal",
        },
        2,
      ),
      { kind: "refusal" },
      3,
    );
    const two = [{ url: A }, { url: B }];
    let firstA = 0;
    for (let i = 0; i < 200; i++)
      if (quoteSubset(two, { [A]: bad }, 1, () => i / 200)[0].url === A)
        firstA++;
    expect(firstA).toBeLessThan(100);
  });

  it("asks only a subset first, and the rest when none of them answered", async () => {
    addUserRelayer(config, C);
    const asked: string[] = [];
    await quoteFromPool(config, {
      operation: "withdraw",
      ask: async (relayer) => {
        asked.push(relayer.url);
        return {
          fee: "5",
          operation: "withdraw",
          networkCost: { executionWei: "1", l1DataWei: "0" },
        };
      },
      subset: 2,
      request: network,
    });
    expect(asked).toHaveLength(2);
    asked.length = 0;
    await quoteFromPool(config, {
      operation: "withdraw",
      ask: async (relayer) => {
        asked.push(relayer.url);
        if (asked.length <= 2) throw new Error("busy");
        return {
          fee: "5",
          operation: "withdraw",
          networkCost: { executionWei: "1", l1DataWei: "0" },
        };
      },
      subset: 2,
      request: network,
    });
    expect(new Set(asked)).toEqual(new Set([A, B, C]));
  });

  it("resolves a fanned-out write on the first relayer to take it", async () => {
    let slowDone = false;
    const first = await fanOutFirst(
      config,
      async (relayer) => {
        if (relayer.url === A)
          return new Promise<string>((done) =>
            setTimeout(() => {
              slowDone = true;
              done(A);
            }, 200),
          );
        return relayer.url;
      },
      { request: network },
    );
    expect(first.url).toBe(B);
    expect(slowDone).toBe(false);
    // A relayer that never answers times out; one that takes it still wins.
    const hung = await fanOutFirst(
      config,
      (relayer) =>
        relayer.url === A
          ? new Promise<string>(() => {})
          : Promise.resolve("ok"),
      { request: network, timeoutMs: 20 },
    );
    expect(hung.value).toBe("ok");
    await expect(
      fanOutFirst(config, () => new Promise<string>(() => {}), {
        request: network,
        timeoutMs: 20,
      }),
    ).rejects.toThrow("in time");
  });
});

describe("the list when relayerUrl is replaced", () => {
  it("survives a Tor mirror taking over relayerUrl", () => {
    const onion = `http://${"a".repeat(56)}.onion`;
    vi.stubGlobal("location", {
      origin: onion,
      hostname: new URL(onion).hostname,
      pathname: "/",
    });
    const catalog = {
      kind: "seal-deployments" as const,
      version: 1 as const,
      defaultDeploymentId: config.deploymentId,
      deployments: [{ ...config, relayerDiscoverKey: true }],
    };
    const [mirrored] = onionRelayerCatalog(catalog, onion).deployments;
    expect(mirrored.relayerUrl).toBe(onion);
    expect(relayerEndpoints(mirrored).map((e) => e.url)).toEqual([onion, A, B]);
  });

  it("puts a custom default first and keeps the deployment's others", () => {
    saveRelayerUrl(config, C);
    const custom = withCustomRelayer(config);
    expect(() => validateConfig(custom)).not.toThrow();
    expect(relayerEndpoints(custom).map((e) => [e.url, e.source])).toEqual([
      [C, "user"],
      [A, "deployment"],
      [B, "deployment"],
    ]);
  });
});
