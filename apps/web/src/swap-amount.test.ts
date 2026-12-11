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
        expect(balance - amount - fee).toBeLessThanOrEqual(1n);
      }
    }
});
it("shows displayed quantities at six decimals for every token, down unless paid, and dust as such", () => {
  expect(formatSwapAmount(1500_000000n, 6)).toBe("1,500");
  expect(formatSwapAmount(1n, 18)).toBe("< 0.000001");
  expect(formatSwapAmount(1234567890000000000n, 18)).toBe("1.234567");
  expect(formatSwapAmount(1234567890000000000n, 18, "up")).toBe("1.234568");
  expect(formatSwapAmount(1999999990000000000n, 18)).toBe("1.999999");
  expect(formatSwapAmount(1999999990000000000n, 18, "nearest")).toBe("2");
  expect(formatSwapAmount(123456789n, 8)).toBe("1.234567");
  expect(formatSwapAmount(1n, 8)).toBe("< 0.000001");
});

describe("plainSwapAmount", () => {
  it("shows plain digits for an amount field, six decimals or eight for Bitcoin", () => {
    expect(plainSwapAmount(885463825285000000n, 18)).toBe("0.885464");
    expect(plainSwapAmount(885463825285000000n, 18, true)).toBe("0.885463");
    expect(plainSwapAmount(1500000000n, 6)).toBe("1500");
    expect(plainSwapAmount(123456789n, 8)).toBe("1.23456789");
    expect(plainSwapAmount(1234567n * 10n ** 18n, 18)).toBe("1234567");
  });
});

it("caps the swap rate at the 25 bps hard cap", () => {
  expect(MAX_PROTOCOL_FEE_BPS).toBe(25);
  expect(() => maxPoolSwapAmount(1000n, 31)).toThrow(RangeError);
  expect(maxPoolSwapAmount(1000n)).toBe(1000n);
});
