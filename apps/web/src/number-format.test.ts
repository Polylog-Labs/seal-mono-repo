import { expect, it } from "vitest";
import { formatUnits } from "ethers";
import { decimalUnits } from "./number-format";

it("formats exact base units without floating point or loss of token precision", () => {
  for (const decimals of [0, 1, 6, 8, 18, 80])
    for (const value of [0n, 1n, -1n, 1000000n, -(2n ** 255n), 2n ** 256n - 1n])
      expect(decimalUnits(value, decimals)).toBe(formatUnits(value, decimals));
});

it("rejects invalid token precision", () => {
  for (const decimals of [-1, 81, 1.5, NaN, Infinity])
    expect(() => decimalUnits(1n, decimals)).toThrow("Invalid token decimals");
});
