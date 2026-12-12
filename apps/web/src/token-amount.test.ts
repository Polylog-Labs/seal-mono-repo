import { describe, expect, it } from "vitest";
import {
  amountPlaces,
  capAmount,
  capAmountText,
  formatTokenAmount,
  formatTokenNumber,
  positionShareUnits,
  positionSharesText,
  tokenAmountText,
} from "./token-amount";

describe("formatTokenAmount", () => {
  it("shows at most six decimals for any other token, trailing zeros dropped", () => {
    expect(
      formatTokenAmount(1_234567890n * 10n ** 9n, 18, "WETH", "down"),
    ).toBe("1.234567");
    expect(formatTokenAmount(1_500_000000n, 6, "XAUT", "down")).toBe("1,500");
    expect(formatTokenAmount(100_100000n, 6, "EURC", "down")).toBe("100.1");
    expect(formatTokenAmount(123456789n, 8, "WBTC", "down")).toBe("1.234567");
    expect(formatTokenAmount(0n, 18, "ETH", "down")).toBe("0");
    expect(formatTokenAmount(5n, 0, "ETH", "down")).toBe("5");
    expect(formatTokenAmount(1234n, 2, "ETH", "down")).toBe("12.34");
  });

  it("shows a dollar stablecoin at most three decimals, trailing zeros dropped", () => {
    // Aave's share→asset dust: 100.000015 USDC, 500.000009 USDT.
    expect(formatTokenAmount(100_000015n, 6, "USDC", "nearest")).toBe("100");
    expect(formatTokenAmount(500_000009n, 6, "USDT", "nearest")).toBe("500");
    // 99.191610596423536572 DAI, the minimum of a 100 USDT swap.
    expect(formatTokenAmount(99_191610596423536572n, 18, "DAI", "down")).toBe(
      "99.191",
    );
    expect(formatTokenAmount(1_500_000000n, 6, "USDC", "down")).toBe("1,500");
    expect(formatTokenAmount(100_100000n, 6, "PYUSD", "down")).toBe("100.1");
    expect(formatTokenAmount(0n, 6, "USDC", "nearest")).toBe("0");
  });

  it("rounds as the caller says: down, up or to the nearest", () => {
    const usdc = 1_999_600n; // 1.9996 USDC
    expect(formatTokenAmount(usdc, 6, "USDC", "down")).toBe("1.999");
    expect(formatTokenAmount(usdc, 6, "USDC", "up")).toBe("2");
    expect(formatTokenAmount(usdc, 6, "USDC", "nearest")).toBe("2");
    expect(formatTokenAmount(1_234_499n, 6, "USDC", "nearest")).toBe("1.234");
    expect(formatTokenAmount(1_234_500n, 6, "USDC", "nearest")).toBe("1.235");
    expect(formatTokenAmount(1_234_001n, 6, "USDC", "up")).toBe("1.235");
    const value = 1_999999999n * 10n ** 9n; // 1.999999999 at 18 decimals
    expect(formatTokenAmount(value, 18, "WETH", "down")).toBe("1.999999");
    expect(formatTokenAmount(value, 18, "WETH", "up")).toBe("2");
    expect(formatTokenAmount(value, 18, "WETH", "nearest")).toBe("2");
    // A relay fee of 0.367894999996 USDC in 12-decimal shares, up.
    expect(formatTokenAmount(367894999996n, 12, "USDC", "up")).toBe("0.368");
    expect(formatTokenAmount(367894999996n, 12, "USDC", "down")).toBe("0.367");
    // Exact amounts are never moved.
    expect(formatTokenAmount(370000n, 6, "USDC", "up")).toBe("0.37");
    expect(formatTokenAmount(370000n, 6, "USDC", "down")).toBe("0.37");
  });

  it("says dust instead of rounding it away or up", () => {
    expect(formatTokenAmount(1n, 18, "WETH", "down")).toBe("< 0.000001");
    expect(formatTokenAmount(999_999_999_999n, 18, "WETH", "up")).toBe(
      "< 0.000001",
    );
    expect(formatTokenAmount(1_000_000_000_000n, 18, "WETH", "down")).toBe(
      "0.000001",
    );
    expect(formatTokenAmount(1n, 8, "WBTC", "down")).toBe("< 0.000001");
    // Six decimals or fewer: the smallest unit is shown.
    expect(formatTokenAmount(1n, 6, "EURC", "down")).toBe("0.000001");
    expect(formatTokenAmount(-1n, 18, "WETH", "down")).toBe("-< 0.000001");
    // A stablecoin: never "0" for a non-zero amount, whichever way it rounds.
    expect(formatTokenAmount(1n, 6, "USDC", "nearest")).toBe("< 0.001");
    expect(formatTokenAmount(999n, 6, "USDC", "down")).toBe("< 0.001");
    expect(formatTokenAmount(999n, 6, "USDC", "up")).toBe("< 0.001");
    expect(formatTokenAmount(1000n, 6, "USDC", "down")).toBe("0.001");
    expect(formatTokenAmount(1n, 18, "DAI", "nearest")).toBe("< 0.001");
  });

  it("groups large amounts without losing digits", () => {
    expect(
      formatTokenAmount(123_456_789_012_345_678_901_234567n, 6, "XAUT", "down"),
    ).toBe("123,456,789,012,345,678,901.234567");
    expect(formatTokenAmount(10n ** 30n + 1n, 18, "WETH", "up")).toBe(
      "1,000,000,000,000.000001",
    );
    expect(formatTokenAmount(-1_234_560000n, 6, "USDC", "down")).toBe(
      "-1,234.56",
    );
  });

  it("keeps six places for a position's shares, even of a stablecoin", () => {
    expect(amountPlaces("USDC")).toBe(3);
    expect(amountPlaces("USDC shares")).toBe(6);
    expect(amountPlaces("WETH")).toBe(6);
    expect(formatTokenAmount(1_234567n, 6, "USDC shares", "down")).toBe(
      "1.234567",
    );
  });
});

describe("formatTokenNumber", () => {
  it("formats numbers through their shortest decimal form", () => {
    // Binary 1.13 is 1.12999…: still 1.13, rounding down.
    expect(formatTokenNumber(1.13, "WETH", "down")).toBe("1.13");
    expect(formatTokenNumber(0.1 + 0.2, "WETH", "down")).toBe("0.3");
    expect(formatTokenNumber(0.123456789, "WETH", "down")).toBe("0.123456");
    expect(formatTokenNumber(0.123456789, "WETH", "up")).toBe("0.123457");
    expect(formatTokenNumber(0.123456789, "USDC", "nearest")).toBe("0.123");
    expect(formatTokenNumber(100.000015, "USDC", "down")).toBe("100");
    expect(formatTokenNumber(2400, "WETH", "down")).toBe("2,400");
    expect(formatTokenNumber(1e-7, "WETH", "down")).toBe("< 0.000001");
    expect(formatTokenNumber(1e-7, "USDC", "down")).toBe("< 0.001");
    expect(formatTokenNumber(1.5e21, "WETH", "down")).toBe(
      "1,500,000,000,000,000,000,000",
    );
    expect(formatTokenNumber(Number.NaN, "WETH", "down")).toBe("—");
  });
});

describe("positionSharesText", () => {
  const usdc = { symbol: "USDC", decimals: 6, mode: "aave" };
  it("values shares at the balance's rate, in the token", () => {
    // 1,993.94160452007 shares at 12 decimals, at 1.1 USDC a share.
    const rate = { assets: 11_000000n, shares: 10n * 10n ** 12n };
    expect(positionSharesText(usdc, 1_993_941604520070n, rate, "down")).toBe(
      "2,193.335 USDC",
    );
    expect(positionSharesText(usdc, 1_993_941604520070n, rate, "nearest")).toBe(
      "2,193.336 USDC",
    );
    expect(positionSharesText(usdc, 1n, rate, "up")).toBe("< 0.001 USDC");
    expect(positionSharesText(usdc, 1n, rate, "down")).toBe("0 USDC");
  });

  it("knows idle shares are token units, and caps shares it can't value", () => {
    const idle = { ...usdc, mode: "idle" };
    // A first payment received: no balance read yet, or a zero one.
    expect(positionSharesText(idle, 25_000000n, undefined, "nearest")).toBe(
      "25 USDC",
    );
    expect(
      positionSharesText(
        idle,
        25_000000n,
        { assets: 0n, shares: 0n },
        "nearest",
      ),
    ).toBe("25 USDC");
    expect(positionShareUnits(idle, 25_000000n, undefined)).toBe(25_000000n);
    // Shares keep six places: they are no amount of the stablecoin.
    expect(positionSharesText(usdc, 367894999996n, undefined, "up")).toBe(
      "0.367895 USDC shares",
    );
  });
});

it("names amounts with their symbol", () => {
  expect(tokenAmountText(370000n, 6, "USDC", "up")).toBe("0.37 USDC");
  expect(tokenAmountText(100_000015n, 6, "USDC", "nearest")).toBe("100 USDC");
  expect(tokenAmountText(1_000015n * 10n ** 12n, 18, "WETH", "nearest")).toBe(
    "1.000015 WETH",
  );
});

describe("capAmount", () => {
  it("cuts a written decimal to its unit's places, and leaves one that fits", () => {
    expect(capAmount("100.000015", "USDC", "nearest")).toBe("100");
    expect(capAmount("1993.9416", "USDC", "down")).toBe("1,993.941");
    expect(capAmount("1993.9416", "USDC", "nearest")).toBe("1,993.942");
    expect(capAmount("1993.94", "USDC", "nearest")).toBe("1993.94");
    expect(capAmount("0.0001", "USDC", "nearest")).toBe("< 0.001");
    expect(capAmount("1993.94160452007", "USDC shares", "nearest")).toBe(
      "1,993.941605",
    );
    expect(capAmount("0.1512345678", "WETH", "nearest")).toBe("0.151235");
    expect(capAmount("25", "USDC", "nearest")).toBe("25");
  });
});

describe("capAmountText", () => {
  it("cuts recorded amount lines to the places of the unit after each number", () => {
    expect(capAmountText("1993.94160452007 USDC shares", "down")).toBe(
      "1,993.941604 USDC shares",
    );
    expect(capAmountText("100 USDC", "nearest")).toBe("100 USDC");
    expect(capAmountText("0.5 WETH", "nearest")).toBe("0.5 WETH");
    expect(capAmountText("99.191610596423536572 DAI", "down")).toBe(
      "99.191 DAI",
    );
    expect(capAmountText("100.000015 USDC", "nearest")).toBe("100 USDC");
    expect(capAmountText("0.151234567 WETH", "nearest")).toBe("0.151235 WETH");
    expect(capAmountText("25.0004 USDC → 0.01 WETH", "nearest")).toBe(
      "25 USDC → 0.01 WETH",
    );
  });

  it("says a recorded stablecoin dust amount at the stablecoin's places", () => {
    expect(capAmountText("< 0.000001 USDC", "nearest")).toBe("< 0.001 USDC");
    expect(capAmountText("< 0.000001 WETH", "nearest")).toBe("< 0.000001 WETH");
    expect(capAmountText("0.0004 USDC", "nearest")).toBe("< 0.001 USDC");
  });
});
