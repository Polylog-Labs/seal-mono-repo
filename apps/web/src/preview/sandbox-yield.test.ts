import { expect, test } from "vitest";
import { apyFromApr } from "../math";
import { RATE_SAVED_AGE } from "./rate-cache";
import { sandboxPortfolioYield } from "./sandbox-yield";

test("missing, partial and expired references use exactly 3.14% APY", () => {
  const now = Date.now();
  const holdings = [
    { symbol: "USDC" as const, value: 100 },
    { symbol: "WETH" as const, value: 50 },
  ];
  for (const rates of [
    [],
    [{ symbol: "USDC" as const, apr: 0.05, fetchedAt: now }],
    holdings.map(({ symbol }) => ({
      symbol,
      apr: 0.05,
      fetchedAt: now - RATE_SAVED_AGE,
    })),
  ]) {
    const result = sandboxPortfolioYield(holdings, rates, now);
    expect(result.fallback).toBe(true);
    expect(apyFromApr(result.apr)).toBeCloseTo(0.0314, 12);
  }
});

test("complete references replace fallback, including valid zero rates", () => {
  const now = Date.now();
  expect(
    sandboxPortfolioYield(
      [
        { symbol: "USDC", value: 100 },
        { symbol: "WETH", value: 100 },
      ],
      [
        { symbol: "USDC", apr: 0.06, fetchedAt: now },
        { symbol: "WETH", apr: 0, fetchedAt: now },
      ],
      now,
    ),
  ).toEqual({ fallback: false, apr: 0.03 });
  expect(
    sandboxPortfolioYield([{ symbol: "USDC", value: 0 }], [], now),
  ).toEqual({ fallback: false, apr: 0 });
});
