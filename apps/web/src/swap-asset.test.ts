import { expect, it } from "vitest";
import {
  assetKey,
  assetSymbol,
  canEarn,
  isEarning,
  parseAsset,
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
