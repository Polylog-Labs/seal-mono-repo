import { describe, expect, it } from "vitest";
import {
  formatSwapAmount,
  MAX_PROTOCOL_FEE_BPS,
  maxPoolSwapAmount,
  plainSwapAmount,
} from "./swap-amount";

it("MAX leaves room for each capped pair rate at every supported token precision", () => {
  for (const bps of [0, 10, 15, 25])
    for (const decimals of [6, 8, 18]) {
      for (const balance of [0n, 1n, 1001n, 12345n * 10n ** BigInt(decimals)]) {
        const amount = maxPoolSwapAmount(balance, bps);
        const fee = (amount * BigInt(bps)) / 10000n;
        expect(amount + fee).toBeLessThanOrEqual(balance);
        const next = amount + 1n;
        expect(next + (next * BigInt(bps)) / 10000n).toBeGreaterThan(balance);
      }
    }
});
it("shows displayed quantities as every token amount shows, rounded as asked, and dust as such", () => {
  expect(formatSwapAmount(1500_000000n, 6, "USDC", "down")).toBe("1,500");
  expect(formatSwapAmount(100_000015n, 6, "USDC", "nearest")).toBe("100");
  expect(formatSwapAmount(1_999_500n, 6, "USDC", "down")).toBe("1.999");
  expect(formatSwapAmount(1_999_500n, 6, "USDC", "nearest")).toBe("2");
  expect(formatSwapAmount(1n, 6, "USDC", "nearest")).toBe("< 0.001");
  expect(formatSwapAmount(1n, 18, "WETH", "down")).toBe("< 0.000001");
  expect(formatSwapAmount(1234567890000000000n, 18, "WETH", "down")).toBe(
    "1.234567",
  );
  expect(formatSwapAmount(1234567890000000000n, 18, "WETH", "up")).toBe(
    "1.234568",
  );
  expect(formatSwapAmount(1999999990000000000n, 18, "WETH", "down")).toBe(
    "1.999999",
  );
  expect(formatSwapAmount(1999999990000000000n, 18, "WETH", "nearest")).toBe(
    "2",
  );
  expect(formatSwapAmount(123456789n, 8, "WBTC", "down")).toBe("1.234567");
  expect(formatSwapAmount(1n, 8, "WBTC", "down")).toBe("< 0.000001");
});

describe("plainSwapAmount", () => {
  it("shows plain digits for an amount field: six decimals, eight for Bitcoin, three for a dollar stablecoin", () => {
    expect(plainSwapAmount(885463825285000000n, 18, "WETH", "nearest")).toBe(
      "0.885464",
    );
    expect(plainSwapAmount(885463825285000000n, 18, "WETH", "down")).toBe(
      "0.885463",
    );
    expect(plainSwapAmount(1500000000n, 6, "USDC", "nearest")).toBe("1500");
    expect(plainSwapAmount(123456789n, 8, "WBTC", "nearest")).toBe(
      "1.23456789",
    );
    expect(plainSwapAmount(1234567n * 10n ** 18n, 18, "WETH", "down")).toBe(
      "1234567",
    );
    expect(plainSwapAmount(100_000015n, 6, "USDC", "nearest")).toBe("100");
    expect(plainSwapAmount(99_999600n, 6, "USDC", "nearest")).toBe("100");
    expect(plainSwapAmount(99_999600n, 6, "USDC", "down")).toBe("99.999");
    expect(plainSwapAmount(1_234567n * 10n ** 12n, 18, "DAI", "nearest")).toBe(
      "1.235",
    );
    expect(plainSwapAmount(400n, 6, "USDT", "nearest")).toBe("< 0.001");
    expect(plainSwapAmount(0n, 6, "USDT", "nearest")).toBe("0");
  });
});

it("caps the swap rate at the 25 bps hard cap", () => {
  expect(MAX_PROTOCOL_FEE_BPS).toBe(25);
  expect(() => maxPoolSwapAmount(1000n, 31)).toThrow(RangeError);
  expect(maxPoolSwapAmount(1000n)).toBe(1000n);
});
