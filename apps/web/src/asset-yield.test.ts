import { describe, expect, it } from "vitest";
import { dailyAssetEarnings } from "./asset-yield";

describe("daily asset earnings", () => {
  it("uses only the earning portion and reverses compounding exactly once", () => {
    const apy = Math.expm1(0.04);
    expect(dailyAssetEarnings(2500_000000n, 6, apy)).toBeCloseTo(100 / 365, 12);
    expect(dailyAssetEarnings(10n ** 18n, 18, apy)).toBeCloseTo(0.04 / 365, 12);
  });
  it("distinguishes idle assets, zero rates, and unavailable rates", () => {
    expect(dailyAssetEarnings(0n, 6)).toBe(0);
    expect(dailyAssetEarnings(100n, 6, 0)).toBe(0);
    expect(dailyAssetEarnings(100n, 6)).toBeUndefined();
    expect(dailyAssetEarnings(100n, 6, NaN)).toBeUndefined();
  });
});
