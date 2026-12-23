import { afterEach, expect, it, vi } from "vitest";
import { testMarket } from "../../e2e/fixtures/margin-market";
import { parseCandles, priceHistory } from "./candles";
import { observationOffsets } from "./market";

const { WETH, USDC } = testMarket().network;
const now = Math.floor(Date.now() / 900000) * 900;
const bar = (at: number) => [at, 2100, 2150, 1900, 1920, 12];
const payload = (rows: unknown[]) => ({
  meta: { base: { address: WETH }, quote: { address: USDC } },
  data: { attributes: { ohlcv_list: rows } },
});
afterEach(() => vi.unstubAllGlobals());

it("ends a TWAP at the last observation and skips inactive or undersized pools", () => {
  const recent = now - 20;
  expect(observationOffsets(now, recent - 2200, recent, 900)).toEqual([
    1820, 920, 20,
  ]);
  expect(observationOffsets(now, recent - 900, recent, 900)).toEqual([]);
  expect(observationOffsets(now, recent, recent, 900)).toEqual([]);
  expect(observationOffsets(now, now - 10000, now - 4000, 900)).toEqual([]);
  expect(observationOffsets(now, now - 10000, now + 1, 900)).toEqual([]);
  const week = 7 * 86400;
  expect(observationOffsets(now, now - 2 * week, now, 14400)).toHaveLength(43);
  expect(observationOffsets(now, now - week, recent, 900)).toHaveLength(169);
  expect(observationOffsets(now, now - week, recent, 900, 3)).toEqual([
    2720, 1820, 920, 20,
  ]);
  expect(
    observationOffsets(now, now - 2 * week, recent, 14400)[0],
  ).toBeLessThanOrEqual(week);
});

it("uses real pool orientation and rejects invalid, stale, unrelated or duplicate bars", () => {
  const body = payload([
    bar(now),
    bar(now - 900),
    bar(now - 900),
    bar(now - 1),
    bar(now + 900),
    [now - 1800, 10, 8, 2, 9, 20],
    bar(now - 900000),
    [now - 2700, 10, 11, 9, 10, -1],
  ]);
  const points = parseCandles(body, WETH, USDC, 15, now);
  expect(points.map((p) => p.time)).toEqual([now - 900, now]);
  expect(points[0]).toMatchObject({
    open: 2100,
    high: 2150,
    low: 1900,
    close: 1920,
    volume: 12,
  });
  expect(parseCandles(body, USDC, WETH, 15, now)).toEqual([]);
  expect(parseCandles(body, WETH, USDC, 15, now + 3600)).toEqual([]);
  expect(
    parseCandles(
      { ...body, meta: { base: { address: 123 } } },
      WETH,
      USDC,
      15,
      now,
    ),
  ).toEqual([]);
});

it("requests seven days with bounded pagination only after opt-in and shares the result", async () => {
  const market = testMarket();
  const recent = Math.floor(Date.now() / 300000) * 300;
  market.pools = async () => [{ address: WETH, fee: 500, liquidity: 1n }];
  const fetcher = vi.fn(async (path: string, init: RequestInit) => {
    const url = new URL(path);
    expect(url.searchParams.get("token")).toBe(WETH.toLowerCase());
    expect(url.searchParams.get("currency")).toBe("token");
    expect(init).toMatchObject({
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "error",
    });
    const before = url.searchParams.get("before_timestamp");
    const end = before ? Math.floor(Number(before) / 300) * 300 : recent;
    return Response.json(
      payload(Array.from({ length: 1000 }, (_, i) => bar(end - i * 300))),
    );
  });
  vi.stubGlobal("fetch", fetcher);
  const read = (enabled: boolean) =>
    priceHistory(market, "WETH", "USDC", 5, enabled);
  expect((await read(false)).points).toEqual([]);
  expect(fetcher).not.toHaveBeenCalled();
  const [a, b] = await Promise.all([read(true), read(true)]);
  expect(a.source).toBe("GeckoTerminal");
  expect(a.points).toHaveLength(2016);
  expect(a.points).toEqual(b.points);
  expect(a.points[0].time).toBe(recent - 2015 * 300);
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it("uses pool observations when the candle provider fails and leaves missing history empty", async () => {
  const m = testMarket(8453);
  m.pools = async () => [{ address: USDC, fee: 500, liquidity: 1n }];
  const observed = [
    { time: now - 900, close: 1852 },
    { time: now, close: 1892 },
  ];
  m.history = async () => observed;
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  expect(await priceHistory(m, "WETH", "USDC", 15, true)).toEqual({
    source: "Uniswap v3 · TWAP",
    points: observed,
  });
  m.history = async () => {
    throw new Error("no observations");
  };
  expect((await priceHistory(m, "WETH", "USDC", 15, true)).points).toEqual([]);
});
