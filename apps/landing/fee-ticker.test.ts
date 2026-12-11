import { describe, expect, it } from "vitest";
import { DURATION, START, feeAt, formatFee } from "./fee-ticker";

describe("fee ticker", () => {
  it("starts at 0.50% and ends at exactly 0%", () => {
    expect(START).toBe(0.5);
    expect(formatFee(feeAt(0))).toBe("0.50%");
    expect(formatFee(feeAt(-100))).toBe("0.50%");
    expect(formatFee(feeAt(DURATION))).toBe("0%");
    expect(formatFee(feeAt(DURATION * 10))).toBe("0%");
  });

  it("only ever counts down, in whole basis points", () => {
    let previous = Infinity;
    for (let elapsed = 0; elapsed <= DURATION; elapsed += 16) {
      const fee = feeAt(elapsed);
      expect(fee).toBeLessThanOrEqual(previous);
      expect(Math.round(fee * 100)).toBeCloseTo(fee * 100, 9);
      previous = fee;
    }
  });

  it("drops quickly, then lands on the last few ticks", () => {
    expect(feeAt(DURATION * 0.25)).toBeLessThan(0.25);
    const seen = new Set<string>();
    for (let elapsed = 0; elapsed <= DURATION; elapsed += 4)
      seen.add(formatFee(feeAt(elapsed)));
    for (const tick of ["0.03%", "0.02%", "0.01%", "0%"])
      expect(seen.has(tick)).toBe(true);
  });
});
