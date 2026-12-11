import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MARKET_ASSETS } from "../src/market-data";
import type { IncomingMessage, ServerResponse } from "node:http";
const now = Date.now();
beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(now);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const llama = (timestamp = now / 1000) => ({
  coins: Object.fromEntries(
    MARKET_ASSETS.map((asset) => [
      asset.llamaId,
      { price: 2, timestamp, confidence: 0.99 },
    ]),
  ),
});
it("batches fixed token addresses, deduplicates visitors, and avoids the fallback when all quotes are fresh", async () => {
  const fetcher = vi.fn(async (_url: string) => Response.json(llama()));
  vi.stubGlobal("fetch", fetcher);
  const { cachedMarket } = await import("./market");
  const [a, b] = await Promise.all([
    cachedMarket("prices"),
    cachedMarket("prices"),
  ]);
  expect(a).toEqual(b);
  expect(Object.keys(a.quotes!)).toHaveLength(9);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls[0][0]).toContain(
    "coins.llama.fi/prices/current/ethereum:",
  );
  await cachedMarket("prices");
  expect(fetcher).toHaveBeenCalledTimes(1);
});
it("falls back after throttling and keeps a fresher primary quote", async () => {
  const body = llama();
  delete (body.coins as Record<string, unknown>)[MARKET_ASSETS[0].llamaId];
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(Response.json(body))
    .mockResolvedValueOnce(
      Response.json({
        "usd-coin": { usd: 1, last_updated_at: now / 1000 },
        tether: { usd: 9, last_updated_at: now / 1000 - 60 },
      }),
    );
  vi.stubGlobal("fetch", fetcher);
  const { readPrices } = await import("./market");
  const result = await readPrices();
  expect(result.quotes?.USDC?.source).toBe("coingecko");
  expect(result.quotes?.USDT?.usd).toBe(2);
  fetcher
    .mockResolvedValueOnce(new Response("", { status: 429 }))
    .mockResolvedValueOnce(
      Response.json({ "usd-coin": { usd: 1, last_updated_at: now / 1000 } }),
    );
  expect((await readPrices()).quotes?.USDC?.usd).toBe(1);
});
it("retains the original quote time on provider failure, with bounded retries", async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(Response.json(llama()))
    .mockRejectedValue(new Error("timeout"));
  vi.stubGlobal("fetch", fetcher);
  const { cachedMarket } = await import("./market");
  await cachedMarket("prices");
  vi.setSystemTime(now + 6 * 60_000);
  expect((await cachedMarket("prices")).quotes?.USDC?.updatedAt).toBe(now);
  await cachedMarket("prices");
  expect(fetcher).toHaveBeenCalledTimes(3);
  vi.setSystemTime(now + 61 * 60_000);
  await expect(cachedMarket("prices")).rejects.toThrow("Prices unavailable");
});
it("fails over Aave reads without issuing any wallet or state-changing calls", async () => {
  const methods: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      if (url.includes("publicnode")) throw new Error("offline");
      const body = JSON.parse(init.body as string);
      methods.push(body.method);
      const result =
        body.method === "eth_chainId"
          ? "0x1"
          : body.method === "eth_blockNumber"
            ? "0x123"
            : "0x" +
              "0".repeat(128) +
              (5n * 10n ** 25n).toString(16).padStart(64, "0") +
              "0".repeat(64) +
              (8n * 10n ** 25n).toString(16).padStart(64, "0");
      return Response.json({ jsonrpc: "2.0", id: body.id, result });
    }),
  );
  const { readRates } = await import("./market");
  const rates = (await readRates()).rates!;
  expect(rates).toHaveLength(9);
  expect(rates[0].apr).toBeCloseTo(0.05);
  expect(rates[0].borrowApr).toBeCloseTo(0.08);
  expect(methods).toEqual([
    "eth_chainId",
    "eth_blockNumber",
    // Every Aave asset's reserve, XAUT's included (Aave only since it is freezable).
    ...Array(9).fill("eth_call"),
  ]);
});
it("rejects arbitrary URLs, account data, duplicate parameters and unsupported symbols before fetching", async () => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  const { default: handler } = await import("./market");
  for (const url of [
    "/api/market?kind=prices&wallet=0x123",
    "/api/market?kind=prices&url=https://example.com",
    "/api/market?kind=history&symbol=USDC",
    "/api/market?kind=prices&kind=history",
    "/api/market?kind=rates&symbol=USDC",
    "/api/market?kind=rates&chainId=42161",
    "/api/market?kind=rates&chainId=1&chainId=8453",
    "/api/market?kind=prices&chainId=8453",
    "/api/market?kind=staking",
  ]) {
    const response = { statusCode: 200, setHeader: vi.fn(), end: vi.fn() };
    await handler(
      { url, method: "GET" } as IncomingMessage,
      response as unknown as ServerResponse,
    );
    expect(response.statusCode).toBe(400);
  }
  expect(fetcher).not.toHaveBeenCalled();
});

it("keeps Base and Ethereum rate caches separate and uses each network's token contracts", async () => {
  const calls: { url: string; method: string; data?: string }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string);
      const base = url.includes("base");
      calls.push({ url, method: body.method, data: body.params[0]?.data });
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result:
          body.method === "eth_chainId"
            ? base
              ? "0x2105"
              : "0x1"
            : body.method === "eth_blockNumber"
              ? "0x123"
              : "0x" +
                "0".repeat(128) +
                ((base ? 2n : 5n) * 10n ** 25n).toString(16).padStart(64, "0") +
                "0".repeat(128),
      });
    }),
  );
  const { cachedMarket } = await import("./market");
  const eth = await cachedMarket("rates", 1);
  const base = await cachedMarket("rates", 8453);
  expect(eth.rates?.find((rate) => rate.symbol === "USDC")?.apr).toBeCloseTo(
    0.05,
  );
  expect(base.rates?.find((rate) => rate.symbol === "USDC")?.apr).toBeCloseTo(
    0.02,
  );
  expect(base.rates?.some((rate) => rate.symbol === "USDT")).toBe(false);
  expect(
    calls.some(
      (call) =>
        call.url.includes("base") &&
        call.data?.endsWith("833589fcd6edb6e08f4c7c32d4f71b54bda02913"),
    ),
  ).toBe(true);
  const before = calls.length;
  await cachedMarket("rates", 1);
  await cachedMarket("rates", 8453);
  expect(calls).toHaveLength(before);
});
