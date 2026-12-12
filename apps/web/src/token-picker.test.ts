import { describe, expect, it } from "vitest";
import { tokenPickerList } from "./token-picker";

const tokens = ["USDC", "USDT", "WETH", "WBTC", "EURC"] as const;
type Token = (typeof tokens)[number];
const held: Partial<Record<Token, number>> = {
  USDC: 25,
  WETH: 0.5,
  WBTC: 0,
  EURC: 30,
};
const prices: Partial<Record<Token, number>> = {
  USDC: 1,
  USDT: 1,
  WETH: 3000,
  WBTC: 60000,
};

describe("the asset pickers' order", () => {
  it("swap: the tokens held by value, with what they can use, then every other token", () => {
    const list = tokenPickerList(tokens, {
      held: (t) => held[t] ?? 0,
      usd: (t) => prices[t],
      all: true,
    });
    // WETH $1,500, USDC $25, EURC has no price: last of the held, and shown all the same.
    expect(list.options).toEqual(["WETH", "USDC", "EURC", "USDT", "WBTC"]);
    expect(list.restFrom).toBe(3);
    expect(list.balances).toEqual({
      WETH: "0.5 WETH",
      USDC: "25 USDC",
      EURC: "30 EURC",
    });
    // Nothing held: no "Available 0".
    expect(list.balances.WBTC).toBeUndefined();
    expect(list.balances.USDT).toBeUndefined();
  });

  it("transfers: only the tokens held, and what each can send now", () => {
    const list = tokenPickerList(tokens, {
      held: (t) => held[t] ?? 0,
      available: (t) => (t === "USDC" ? 20 : (held[t] ?? 0)),
      usd: (t) => prices[t],
    });
    expect(list.options).toEqual(["WETH", "USDC", "EURC"]);
    expect(list.restFrom).toBe(3);
    // Orders hold 5 of the 25 USDC: the picker offers the 20 free.
    expect(list.balances.USDC).toBe("20 USDC");
  });

  it("keeps the list's order for equal values, masks amounts, and names a version by its token", () => {
    const keys = ["USDT:aave", "USDC", "USDT"] as const;
    const list = tokenPickerList(keys, {
      held: () => 10,
      usd: () => 1,
      symbol: (key) => key.split(":")[0],
      all: true,
    });
    expect(list.options).toEqual(["USDT:aave", "USDC", "USDT"]);
    expect(list.balances["USDT:aave"]).toBe("10 USDT");
    expect(
      tokenPickerList(keys, { held: () => 10, hidden: true }).balances.USDC,
    ).toBe("••••");
  });

  it("holds nothing: everything is the rest, with no amounts", () => {
    const list = tokenPickerList(tokens, { held: () => 0, all: true });
    expect(list.options).toEqual([...tokens]);
    expect(list.restFrom).toBe(0);
    expect(list.balances).toEqual({});
    expect(tokenPickerList(tokens, { held: () => 0 }).options).toEqual([]);
  });
});
