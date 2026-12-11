import { expect, it } from "vitest";
import { portfolioYield } from "./portfolio-yield";

const now = 1_800_000_000_000;
const deposits = {
  assets: [
    { valueUsd: 1000, apr: 0.04, rateAvailable: true },
    { valueUsd: 500, apr: 0.02, rateAvailable: true },
  ],
  fetchedAt: now,
};

it("weights each deposit's rate by its value", () => {
  const result = portfolioYield(deposits, now)!;
  expect(result.totalUsd).toBe(1500);
  expect(result.apr).toBeCloseTo((40 + 10) / 1500);
  expect(result.dailyUsd).toBeCloseTo(50 / 365);
});

it("revalues each asset at its own rate between reads", () => {
  const year = 365 * 86400000;
  const result = portfolioYield(deposits, now + year)!;
  expect(result.totalUsd).toBeCloseTo(
    1000 * Math.exp(0.04) + 500 * Math.exp(0.02),
    5,
  );
});

it("does not invent a rate for a deposit whose rate is unavailable", () => {
  const result = portfolioYield(
    {
      fetchedAt: now,
      assets: [{ valueUsd: 500, apr: 0, rateAvailable: false }],
    },
    now,
  )!;
  expect(result.totalUsd).toBe(500);
  expect(result.apr).toBeUndefined();
});

it("refuses an unpriced asset", () => {
  expect(
    portfolioYield(
      { fetchedAt: now, assets: [{ apr: 0.04, rateAvailable: true }] },
      now,
    ),
  ).toBeUndefined();
});
