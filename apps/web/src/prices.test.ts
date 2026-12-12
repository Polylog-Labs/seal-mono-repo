import { describe, expect, it } from "vitest";
import { ASSETS, type TokenSymbol } from "./assets";
import { forecast } from "./math";
import {
  parseUsdPrices,
  parseFallbackPrices,
  valuePortfolio,
  type UsdPrices,
} from "./prices";

const now = 1_800_000_000_000;
const position = (symbol: TokenSymbol, amount: bigint, netApy = 0) => ({
  token: { symbol, decimals: ASSETS[symbol].decimals },
  balance: amount,
  apr: Math.log1p(netApy) / 0.9,
  feeBPS: 1000,
});
const prices = (values: Partial<Record<TokenSymbol, number>>): UsdPrices =>
  Object.fromEntries(
    Object.entries(values).map(([symbol, usd]) => [
      symbol,
      { usd, updatedAt: now },
    ]),
  );

describe("USD portfolio summary", () => {
  it("keeps balances usable when yield is unknown and uses deployment-specific WBTC backing", () => {
    const held = {
      ...position("WBTC", 100_000_000n),
      apr: 0.04,
      token: { symbol: "WBTC" as const, decimals: 8, mode: "aave" as const },
    };
    const result = valuePortfolio([held], prices({ WBTC: 80000 }), now);
    expect(result.ratesComplete).toBe(true);
    expect(result.weightedApr).toBeCloseTo(0.036);
    const unknown = valuePortfolio(
      [{ ...held, apr: null }],
      prices({ WBTC: 80000 }),
      now,
    );
    expect(unknown.totalUsd).toBe(80000);
    expect(unknown.complete).toBe(true);
    expect(unknown.ratesComplete).toBe(false);
    expect(unknown.assets[0].rateAvailable).toBe(false);
  });
  it("includes gold and bitcoin in total value, while only deposited yield assets earn", () => {
    const result = valuePortfolio(
      [
        position("USDC", 1_000_000_000n, 0.1),
        position("XAUT", 10_000_000n),
        position("WBTC", 50_000_000n),
        position("USDT", 0n, 0.99),
      ],
      prices({ USDC: 1, XAUT: 4000, WBTC: 80000 }),
      now,
    );
    expect(result.complete).toBe(true);
    expect(result.totalUsd).toBe(81000);
    expect(result.weightedApy).toBeCloseTo(100 / 81000, 12);
    expect(result.dailyYieldUsd).toBeCloseTo((1000 * Math.log(1.1)) / 365, 12);
    expect(result.assets).toHaveLength(3);
  });
  it("weights APYs themselves, after fees and USD conversion", () => {
    const result = valuePortfolio(
      [
        position("USDC", 1_000_000_000n, 0.1),
        position("WETH", 1_000_000_000_000_000_000n, 0.2),
      ],
      prices({ USDC: 1, WETH: 2000 }),
      now,
    );
    expect(result.weightedApy).toBeCloseTo(1 / 6, 12);
    expect(Math.expm1(result.weightedApr)).not.toBeCloseTo(1 / 6, 5);
  });
  it("never presents a partial or stale valuation as a complete total", () => {
    const held = [position("USDC", 1_000_000n), position("XAUT", 1_000_000n)];
    expect(valuePortfolio(held, prices({ USDC: 1 }), now).missing).toEqual([
      "XAUT",
    ]);
    expect(
      valuePortfolio(held, prices({ USDC: 1, XAUT: 4000 }), now + 300_000)
        .complete,
    ).toBe(false);
    expect(valuePortfolio([], {}, now).complete).toBe(true);
  });
  it("validates quote numbers, timestamps and euro conversion", () => {
    const quotes = parseUsdPrices(
      {
        "euro-coin": { usd: 1.15, last_updated_at: now / 1000 },
        "tether-gold": { usd: 4000, last_updated_at: now / 1000 - 301 },
        "wrapped-bitcoin": { usd: -10, last_updated_at: now / 1000 },
        weth: { usd: 2000, last_updated_at: now / 1000 + 90 },
      },
      now,
    );
    expect(Object.keys(quotes)).toEqual(["EURC"]);
    expect(
      valuePortfolio([position("EURC", 100_000_000n)], quotes, now).totalUsd,
    ).toBeCloseTo(115);
  });
  it("forecasts each holding separately so custody never compounds", () => {
    const positions = [
      { principal: 1000, apr: Math.log(1.1) },
      { principal: 40000, apr: 0 },
    ];
    const result = forecast(41000, Math.log(1.1) / 41, 1, 0, positions);
    expect(result.balance).toBeCloseTo(41100, 8);
    expect(result.interest).toBeCloseTo(100, 8);
    const halfYear = forecast(41000, 0, 0.5, 0, positions);
    expect(halfYear.balance).toBeCloseTo(40000 + 1000 * Math.sqrt(1.1), 8);
  });
});

it("validates fallback price confidence and age before valuing WBTC", () => {
  const quotes = parseFallbackPrices(
    {
      coins: {
        "coingecko:wrapped-bitcoin": {
          price: 80000,
          timestamp: now / 1000,
          confidence: 0.99,
        },
        "coingecko:tether": {
          price: 1,
          timestamp: now / 1000,
          confidence: 0.1,
        },
        "coingecko:usd-coin": {
          price: 1,
          timestamp: now / 1000 - 400,
          confidence: 0.99,
        },
      },
    },
    now,
  );
  expect(Object.keys(quotes)).toEqual(["WBTC"]);
  expect(
    valuePortfolio([position("WBTC", 38000000n)], quotes, now).totalUsd,
  ).toBe(30400);
});
