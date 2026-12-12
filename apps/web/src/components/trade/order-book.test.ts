import { describe, expect, it } from "vitest";
import {
  bookFromOrders,
  exampleBook,
  inputNumber,
  ladder,
  maxInputNumber,
} from "./order-book";
import { intentAmountAt } from "../../use-intent-book";

it("puts orders selling the base on the ask side and orders buying it on the bid side", () => {
  const book = bookFromOrders(
    [
      { source: "WETH", destination: "USDC", sell: 2, receive: 4000 },
      {
        source: "WETH",
        destination: "USDC",
        sell: 1,
        receive: 2000,
        mine: true,
      },
      { source: "USDC", destination: "WETH", sell: 1900, receive: 1 },
      { source: "USDC", destination: "WETH", sell: 5400, receive: 3 },
      { source: "USDC", destination: "USDT", sell: 10, receive: 10 },
      { source: "WETH", destination: "USDC", sell: 0, receive: 1 },
    ],
    "WETH",
    "USDC",
  );
  // Two asks at the same price merge; the level remembers it includes the user's order.
  expect(book.asks).toEqual([{ price: 2000, size: 3, mine: true }]);
  // Bids are best (highest) first, sized in the base asset.
  expect(book.bids.map((level) => [level.price, level.size])).toEqual([
    [1900, 1],
    [1800, 3],
  ]);
});

it("accumulates depth outward from the best price on one shared scale", () => {
  const { bids, asks, spread, mid } = ladder({
    bids: [
      { price: 99, size: 1 },
      { price: 98, size: 3 },
    ],
    asks: [
      { price: 101, size: 2 },
      { price: 102, size: 6 },
    ],
  });
  expect(bids.map((row) => row.total)).toEqual([1, 4]);
  expect(asks.map((row) => row.total)).toEqual([2, 8]);
  expect(asks.at(-1)!.share).toBe(1);
  expect(bids.at(-1)!.share).toBe(0.5);
  expect(spread!.abs).toBe(2);
  expect(mid).toBe(100);
});

it("shows an empty ladder without inventing a spread", () => {
  const empty = ladder({ bids: [], asks: [] });
  expect(empty.spread).toBeUndefined();
  expect(empty.mid).toBeUndefined();
  expect(exampleBook("A", "B", 0, true)).toEqual({ bids: [], asks: [] });
});

it("builds the same example book every time, straddling the mid price", () => {
  const first = exampleBook("USDC", "USDT", 1, true);
  expect(exampleBook("USDC", "USDT", 1, true)).toEqual(first);
  expect(first.bids.every((level) => level.price < 1)).toBe(true);
  expect(first.asks.every((level) => level.price > 1)).toBe(true);
});

it("formats computed amounts for an input without exponents or trailing zeros", () => {
  expect(inputNumber(1051.449999)).toBe("1051.45");
  expect(inputNumber(1.5)).toBe("1.5");
  expect(inputNumber(0.00000012)).toBe("0.00000012");
  expect(inputNumber(0)).toBe("");
  expect(inputNumber(NaN)).toBe("");
});

it("prices an intent like the adapter: flat, then linear, then flat at the floor", () => {
  const terms = {
    startAmount: 1000n,
    endAmount: 900n,
    auctionStart: 100n,
    auctionEnd: 200n,
  } as Parameters<typeof intentAmountAt>[0];
  expect(intentAmountAt(terms, 50n)).toBe(1000n);
  expect(intentAmountAt(terms, 100n)).toBe(1000n);
  expect(intentAmountAt(terms, 150n)).toBe(950n);
  expect(intentAmountAt(terms, 200n)).toBe(900n);
  expect(intentAmountAt(terms, 999n)).toBe(900n);
  // A limit order never moves.
  expect(
    intentAmountAt({ ...terms, endAmount: 1000n, auctionEnd: 100n }, 150n),
  ).toBe(1000n);
});

describe("maxInputNumber", () => {
  it("rounds a balance down, never up past it", () => {
    expect(maxInputNumber(1098.387899)).toBe("1098.38");
    expect(maxInputNumber(1098.389999)).toBe("1098.38");
    expect(maxInputNumber(12.3456789)).toBe("12.345678");
    expect(maxInputNumber(0.123456789)).toBe("0.12345678");
    expect(maxInputNumber(25)).toBe("25");
    expect(maxInputNumber(1000.1)).toBe("1000.1");
    expect(maxInputNumber(0)).toBe("");
    expect(maxInputNumber(Number.NaN)).toBe("");
  });
  it("never exceeds the value it was given", () => {
    for (const value of [1098.38, 0.1 + 0.2, 999.9999999, 1234.5678, 7.000001])
      expect(Number(maxInputNumber(value))).toBeLessThanOrEqual(value);
  });
});
