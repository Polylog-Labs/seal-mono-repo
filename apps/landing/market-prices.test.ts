import { expect, it } from "vitest";
import { estimatedOutput, parseLandingPrices } from "./market-prices";

it("uses cross rates and excludes zero, invalid and stale prices", () => {
  const prices = parseLandingPrices(
    [
      { symbol: "ETHUSDT", lastPrice: "2500", closeTime: 1000, count: 1 },
      { symbol: "USDCUSDT", lastPrice: "0.99", closeTime: 1000, count: 1 },
      { symbol: "WBTCUSDT", lastPrice: "Infinity", closeTime: 1000, count: 1 },
      { symbol: "DAIUSDT", lastPrice: "0", closeTime: 1000, count: 1 },
    ],
    1000,
  );
  expect(estimatedOutput(prices, "USDC", "WETH", "500", 1000)).toBe(0.198);
  expect(estimatedOutput(prices, "USDC", "DAI", "500", 1000)).toBeUndefined();
  expect(estimatedOutput(prices, "USDC", "WBTC", "500", 1000)).toBeUndefined();
  expect(estimatedOutput(prices, "USDC", "WETH", "500", 61001)).toBeUndefined();
  expect(estimatedOutput(prices, "USDC", "WETH", "-1", 1000)).toBeUndefined();
  expect(() => parseLandingPrices({ message: "unavailable" }, 1000)).toThrow();
});

it("rejects inactive markets and preserves the exchange timestamp", () => {
  expect(() =>
    parseLandingPrices(
      [
        { symbol: "ETHUSDT", lastPrice: "2500", closeTime: 1000, count: 0 },
        { symbol: "WBTCUSDT", lastPrice: "80000", closeTime: 1000, count: 1 },
      ],
      400000,
    ),
  ).toThrow("Prices unavailable");
  const prices = parseLandingPrices(
    [{ symbol: "ETHUSDT", lastPrice: "2500", closeTime: 1000, count: 1 }],
    10000,
  );
  expect(prices.at).toBe(1000);
  expect(prices.values.USDT).toBe(1);
  expect(estimatedOutput(prices, "USDT", "WETH", "500", 61001)).toBeUndefined();
});
