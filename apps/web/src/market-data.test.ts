import { expect, it } from "vitest";
import {
  mergeMarketQuotes,
  parseMarketQuotes,
  PRICE_FRESH_AGE,
  PRICE_SAVED_AGE,
} from "./market-data";
import { valuePortfolio } from "./prices";
import { parsePublicRates } from "./preview/rate-cache";
import { validateConfig } from "./config";
import preview from "../public/preview-config.json";
const now = Date.now();
it("preserves usable older quotes without presenting them as fresh or retaining them indefinitely", () => {
  const quotes = parseMarketQuotes(
    { EURC: { usd: 1.15, updatedAt: now - 15 * 60_000 } },
    now,
  );
  expect(quotes.EURC?.usd).toBe(1.15);
  expect(parseMarketQuotes(quotes, now, PRICE_FRESH_AGE)).toEqual({});
  const position = [
    {
      token: { symbol: "EURC" as const, decimals: 6 },
      balance: 100_000_000n,
      apr: 0,
      feeBPS: 0,
    },
  ];
  expect(valuePortfolio(position, quotes, now).complete).toBe(false);
  expect(valuePortfolio(position, quotes, now, true).totalUsd).toBeCloseTo(115);
  expect(
    valuePortfolio(position, quotes, now + PRICE_SAVED_AGE, true).complete,
  ).toBe(false);
});
it("rejects corrupt quote data and never replaces a newer quote with an older fallback", () => {
  expect(
    parseMarketQuotes(
      {
        USDC: { usd: 0, updatedAt: now },
        USDT: { usd: 1, updatedAt: now + 60_000 },
        WETH: { usd: Infinity, updatedAt: now },
      },
      now,
    ),
  ).toEqual({});
  expect(
    mergeMarketQuotes(
      { USDC: { usd: 1, updatedAt: now } },
      { USDC: { usd: 2, updatedAt: now - 1 } },
    ).USDC?.usd,
  ).toBe(1);
});
it("retains partial saved rates with their actual age, including a genuine zero", () => {
  const config = validateConfig(preview);
  const rates = parsePublicRates(
    [
      { symbol: "USDC", apr: 0, borrowApr: 0, fetchedAt: now - 3 * 60_000 },
      { symbol: "USDT", apr: 0.04, borrowApr: 0.065, fetchedAt: now },
      { symbol: "USDT", apr: 0.99, fetchedAt: now - 20_000 },
      { symbol: "UNKNOWN", apr: 1, fetchedAt: now },
    ],
    config,
    now,
  );
  expect(rates.map((rate) => rate.apr)).toEqual([0, 0.04]);
  expect(rates.map((rate) => rate.borrowApr)).toEqual([0, 0.065]);
  expect(parsePublicRates(rates, config, now + 61 * 60_000)).toEqual([]);
});
it("does not invent a borrow rate from a supply-only cache or invalid rate data", () => {
  for (const borrowApr of [undefined, -1, Infinity, NaN, "0.07"]) {
    const rates = parsePublicRates(
      [{ symbol: "USDC", apr: 0.04, borrowApr, fetchedAt: now }],
      validateConfig(preview),
      now,
    );
    expect(rates[0].apr).toBe(0.04);
    expect(rates[0].borrowApr).toBeUndefined();
  }
});
