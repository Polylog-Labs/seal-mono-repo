import { expect, it } from "vitest";
import {
  assetKey,
  assetSymbol,
  canEarn,
  defaultSwapPair,
  isEarning,
  parseAsset,
  preferredSwapToken,
} from "./swap-asset";

it("keeps the symbol and marks the yield-bearing version", () => {
  expect(assetKey("USDC")).toBe("USDC");
  expect(assetKey("USDC", true)).toBe("USDC:earning");
  expect(parseAsset("USDC:earning")).toEqual({ symbol: "USDC", earning: true });
  expect(parseAsset("USDT")).toEqual({ symbol: "USDT", earning: false });
  expect(assetSymbol("WETH:earning")).toBe("WETH");
  expect(isEarning("WETH")).toBe(false);
});

it("knows which tokens have a yield-bearing version", () => {
  expect(canEarn("USDC")).toBe(true);
});

it("prefers the other dollar token and falls back to a distinct listed asset", () => {
  expect(preferredSwapToken(["ETH", "USDT", "USDC"])).toBe("USDC");
  expect(preferredSwapToken(["ETH", "USDT", "USDC"], "USDC")).toBe("USDT");
  expect(preferredSwapToken(["ETH", "USDT", "USDC"], "USDT")).toBe("USDC");
  expect(preferredSwapToken(["ETH", "USDC"], "USDC")).toBe("ETH");
  expect(preferredSwapToken(["ETH", "USDT"])).toBe("USDT");
  expect(preferredSwapToken(["ETH", "WBTC"], "ETH")).toBe("WBTC");
});

it("can start on a funded asset before prices arrive", () => {
  const tokens = ["ETH", "USDC", "USDT", "WBTC"] as const;
  const balances: Record<string, number> = {
    ETH: 0.1,
    USDC: 0,
    USDT: 0,
    WBTC: 0.05,
  };
  const pair = () =>
    defaultSwapPair(
      tokens,
      (symbol) => balances[symbol],
      () => undefined,
    );
  expect(pair()).toEqual({ source: "ETH", destination: "USDC" });
  balances.USDT = 125;
  balances.USDC = 20;
  expect(pair()).toEqual({ source: "USDT", destination: "USDC" });
});
