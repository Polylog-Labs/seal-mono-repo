import { describe, expect, it } from "vitest";
import {
  capAmountText,
  formatTokenAmount,
  formatTokenNumber,
  positionShareUnits,
  positionSharesText,
  tokenAmountText,
} from "./token-amount";

describe("formatTokenAmount", () => {
  it("shows at most six decimals for any token, trailing zeros dropped", () => {
    // 99.191610596423536572 DAI, the minimum of a 100 USDT swap.
    expect(formatTokenAmount(99_191610596423536572n, 18)).toBe("99.19161");
    expect(formatTokenAmount(1_500_000000n, 6)).toBe("1,500");
    expect(formatTokenAmount(100_100000n, 6)).toBe("100.1");
    expect(formatTokenAmount(123456789n, 8)).toBe("1.234567");
    expect(formatTokenAmount(0n, 18)).toBe("0");
    expect(formatTokenAmount(5n, 0)).toBe("5");
    expect(formatTokenAmount(1234n, 2)).toBe("12.34");
  });

  it("rounds down what the person gets, up what they pay", () => {
    const value = 1_999999999n * 10n ** 9n; // 1.999999999 at 18 decimals
    expect(formatTokenAmount(value, 18)).toBe("1.999999");
    expect(formatTokenAmount(value, 18, "down")).toBe("1.999999");
    expect(formatTokenAmount(value, 18, "up")).toBe("2");
    expect(formatTokenAmount(value, 18, "nearest")).toBe("2");
    // A relay fee of 0.367894999996 USDC in 12-decimal shares, up.
    expect(formatTokenAmount(367894999996n, 12, "up")).toBe("0.367895");
    expect(formatTokenAmount(367894999996n, 12, "down")).toBe("0.367894");
    // Exact amounts are never moved.
    expect(formatTokenAmount(370000n, 6, "up")).toBe("0.37");
  });

  it("says dust instead of rounding it away or up", () => {
    expect(formatTokenAmount(1n, 18)).toBe("< 0.000001");
    expect(formatTokenAmount(999_999_999_999n, 18, "up")).toBe("< 0.000001");
    expect(formatTokenAmount(1_000_000_000_000n, 18)).toBe("0.000001");
    expect(formatTokenAmount(1n, 8)).toBe("< 0.000001");
    // Six decimals or fewer: the smallest unit is shown.
    expect(formatTokenAmount(1n, 6)).toBe("0.000001");
    expect(formatTokenAmount(-1n, 18)).toBe("-< 0.000001");
  });

  it("groups large amounts without losing digits", () => {
    expect(formatTokenAmount(123_456_789_012_345_678_901_234567n, 6)).toBe(
      "123,456,789,012,345,678,901.234567",
    );
    expect(formatTokenAmount(10n ** 30n + 1n, 18, "up")).toBe(
      "1,000,000,000,000.000001",
    );
    expect(formatTokenAmount(-1_234_560000n, 6)).toBe("-1,234.56");
  });
});

describe("formatTokenNumber", () => {
  it("formats numbers through their shortest decimal form", () => {
    // Binary 1.13 is 1.12999…: still 1.13, rounding down.
    expect(formatTokenNumber(1.13)).toBe("1.13");
    expect(formatTokenNumber(0.1 + 0.2)).toBe("0.3");
    expect(formatTokenNumber(0.123456789)).toBe("0.123456");
    expect(formatTokenNumber(0.123456789, "up")).toBe("0.123457");
    expect(formatTokenNumber(2400)).toBe("2,400");
    expect(formatTokenNumber(1e-7)).toBe("< 0.000001");
    expect(formatTokenNumber(1.5e21)).toBe("1,500,000,000,000,000,000,000");
    expect(formatTokenNumber(Number.NaN)).toBe("—");
  });
});

describe("positionSharesText", () => {
  const usdc = { symbol: "USDC", decimals: 6, mode: "aave" };
  it("values shares at the balance's rate, in the token", () => {
    // 1,993.94160452007 shares at 12 decimals, at 1.1 USDC a share.
    const rate = { assets: 11_000000n, shares: 10n * 10n ** 12n };
    expect(positionSharesText(usdc, 1_993_941604520070n, rate)).toBe(
      "2,193.335764 USDC",
    );
    expect(positionSharesText(usdc, 1n, rate, "up")).toBe("0.000001 USDC");
    expect(positionSharesText(usdc, 1n, rate)).toBe("0 USDC");
  });

  it("knows idle shares are token units, and caps shares it can't value", () => {
    const idle = { ...usdc, mode: "idle" };
    // A first payment received: no balance read yet, or a zero one.
    expect(positionSharesText(idle, 25_000000n, undefined)).toBe("25 USDC");
    expect(
      positionSharesText(idle, 25_000000n, { assets: 0n, shares: 0n }),
    ).toBe("25 USDC");
    expect(positionShareUnits(idle, 25_000000n, undefined)).toBe(25_000000n);
    expect(positionSharesText(usdc, 367894999996n, undefined, "up")).toBe(
      "0.367895 USDC shares",
    );
  });
});

it("names amounts with their symbol", () => {
  expect(tokenAmountText(370000n, 6, "USDC", "up")).toBe("0.37 USDC");
});

it("cuts recorded amount lines to six decimals", () => {
  expect(capAmountText("1993.94160452007 USDC shares")).toBe(
    "1,993.941604 USDC shares",
  );
  expect(capAmountText("100 USDC")).toBe("100 USDC");
  expect(capAmountText("0.5 WETH")).toBe("0.5 WETH");
  expect(capAmountText("99.191610596423536572 DAI")).toBe("99.19161 DAI");
});
