import { describe, expect, it } from "vitest";
import {
  extrapolate,
  forecast,
  parseAmount,
  netApr,
  feeRecoveryDays,
  normalizeAmountInput,
} from "./math";
describe("live savings accounting", () => {
  it("keeps only digits and one decimal point of a number field's text", () => {
    for (const [typed, kept] of [
      ["abc", ""],
      ["12a3", "123"],
      ["1e6", "16"],
      ["-.01", "0.01"],
      ["..01", "0.01"],
      ["1.2.3", "1.23"],
      ["1,5", "1.5"],
      ["1,234.56", "1234.56"],
      ["1,234,567", "1234567"],
      ["1 234,56", "1234.56"],
      ["$25", "25"],
      [" 7 ", "7"],
    ])
      expect(normalizeAmountInput(typed)).toBe(kept);
  });
  it("normalizes leading decimals without rounding", () => {
    expect(normalizeAmountInput(".01")).toBe("0.01");
    expect(normalizeAmountInput(".")).toBe("0.");
    expect(normalizeAmountInput(".000000000000000001")).toBe(
      "0.000000000000000001",
    );
    expect(parseAmount(normalizeAmountInput(".00000001"), 8)).toBe(1n);
    for (const value of ["", "0.01", "12345678901234567890.01"])
      expect(normalizeAmountInput(value)).toBe(value);
  });
  it("caps the estimate at 30 seconds and does not invent yield for zero balances", () => {
    expect(extrapolate(10000, 0.05, 3000)).toBe(extrapolate(10000, 0.05, 30));
    expect(extrapolate(10000, 0.05, -5)).toBe(10000);
    expect(extrapolate(0, 0.05, 10)).toBe(0);
    expect(extrapolate(10000, 0, 10)).toBe(10000);
  });
  it("projects contributions correctly at zero yield", () => {
    expect(forecast(10000, 0, 5, 100)).toEqual({
      balance: 16000,
      contributed: 16000,
      interest: 0,
    });
  });
  it("shows a net yield rate and compounding assumption", () => {
    expect(netApr(0.05, 1000)).toBeCloseTo(0.045);
    expect(forecast(10000, 0.045, 1).balance).toBeCloseTo(10460.2786, 3);
  });
  it("adds contributions at month end and accrues them only after deposit", () => {
    expect(forecast(1000, 0, 0.9 / 12, 100).contributed).toBe(1000);
    expect(forecast(1000, 0, 1 / 12, 100).contributed).toBe(1100);
    expect(forecast(0, 0.06, 1.5 / 12, 100).balance).toBeCloseTo(
      100 * Math.exp((0.06 * 0.5) / 12),
    );
  });
  it("parses stablecoin amounts without floating point rounding", () => {
    expect(parseAmount("12345.000001")).toBe(12345000001n);
    for (const value of [
      "0",
      "-1",
      "1e6",
      "1.1234567",
      "NaN",
      "",
      ".1",
      "Infinity",
    ])
      expect(() => parseAmount(value)).toThrow();
  });
  it("earns the fee back from the net deposit at the after-fee rate", () => {
    const principal = 5000 - 4.84;
    const apr = netApr(0.048, 1000);
    const days = feeRecoveryDays(principal, 4.84, apr)!;
    expect(days).toBeCloseTo(8.182665, 5);
    expect(Math.ceil(days)).toBe(9);
    expect(forecast(principal, apr, days / 365).interest).toBeCloseTo(4.84, 8);
    expect(feeRecoveryDays(100 - 4.84, 4.84, apr)).toBeCloseTo(419.162794, 5);
    expect(feeRecoveryDays(principal, 4.84, 0.048)!).toBeLessThan(days);
  });
  it("does not invent fee recovery without principal or positive finite yield", () => {
    for (const [principal, fee, apr] of [
      [0, 1, 0.04],
      [-1, 1, 0.04],
      [100, 1, 0],
      [100, 1, -0.01],
      [100, 0, 0.04],
      [100, 1, NaN],
      [Infinity, 1, 0.04],
      [100, Infinity, 0.04],
    ])
      expect(feeRecoveryDays(principal, fee, apr)).toBeUndefined();
  });
});
