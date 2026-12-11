import { describe, expect, it } from "vitest";
import {
  ASSETS,
  assertAssetPolicy,
  formatAssetUnits,
  isIdle,
  isUsdStable,
  stableCentsAmount,
  stableCentsText,
  type TokenSymbol,
} from "./assets";
import { validateConfig } from "./config";
import { assetAmount, parseAmount } from "./math";
import type { Config } from "./types";

const address = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const config = (): Config => { const value: Config = {
  version: 1,
  local: true,
  chainId: 31337,
  chainName: "Local",
  deploymentId: "mixed",
  rpcUrl: "http://127.0.0.1:8545",
  archiveUrl: "http://127.0.0.1:8787",
  pool: address(1),
  aavePool: address(2),
  // ETH is the hash-based pool's own asset; a token list names ERC-20s.
  tokens: (Object.keys(ASSETS) as TokenSymbol[])
    .filter((symbol) => symbol !== "ETH")
    .map((symbol, i) => ({
      symbol,
      decimals: ASSETS[symbol].decimals,
      mode: ASSETS[symbol].mode,
      address: address(10 + i),
      vault: address(30 + i),
      pool: address(1),
      deploymentBlock: 1,
      scope: "100",
    })),
};
  value.sealPool = { chainId: value.chainId, pool: value.pool, deploymentBlock: 1,
    positions: value.tokens.map(t => ({ token: t.address, symbol: t.symbol, decimals: t.decimals,
      mode: t.mode!, id: "0x" + (BigInt(t.address) | ((t.mode === "aave" ? 1n : 0n) << 160n)).toString(16).padStart(64,"0")
    })) };
  return value;
};

describe("mixed asset display and configuration", () => {
  it("checks direct Aave backing and rejects removed modes without hiding custody violations", () => {
    expect(() =>
      assertAssetPolicy("WBTC", 0, 1000, 0.01, "aave"),
    ).not.toThrow();
    expect(() =>
      assertAssetPolicy("USDC", 0, 1000, null, "aave"),
    ).not.toThrow();
    expect(() => assertAssetPolicy("USDC", 2, 1000, 0.01, "aave")).toThrow();
    expect(() =>
      assertAssetPolicy("wstETH", 0, 1000, 0.01, "aave"),
    ).not.toThrow();
    // XAUT is freezable: Aave only. WETH, WBTC and wstETH have idle twins.
    expect(() => assertAssetPolicy("XAUT", 1, 0, 0, "idle")).toThrow();
    expect(() =>
      assertAssetPolicy("XAUT", 0, 1000, 0.01, "aave"),
    ).not.toThrow();
    expect(() => assertAssetPolicy("wstETH", 1, 0, 0, "idle")).not.toThrow();
    expect(() => assertAssetPolicy("WBTC", 1, 0, 0, "idle")).not.toThrow();
    expect(() => assertAssetPolicy("USDC", 1, 0, 0, "idle")).toThrow();
    // An idle twin still earns nothing and charges nothing.
    expect(() => assertAssetPolicy("WETH", 1, 10, 0, "idle")).toThrow();
  });
  it("requires explicit local recovery to operate without an archive", () => {
    const c = config();
    delete c.archiveUrl;
    expect(() => validateConfig(c)).toThrow(/archive URL/);
    c.recoveryMode = "local";
    expect(validateConfig(c).recoveryMode).toBe("local");
    c.relayerUrl = "https://relay.example";
    expect(() => validateConfig(c)).toThrow(/recovery configuration/);
  });
  it("accepts all nine assets with their actual precisions and permanent modes", () => {
    expect(validateConfig(config()).tokens).toHaveLength(9);
    expect(parseAmount("1.000000000000000001", 18)).toBe(1000000000000000001n);
    expect(parseAmount("0.00000001", 8)).toBe(1n);
    expect(assetAmount(1_000_000_000_000_000_000n, "DAI", 18)).toBe("$1.00");
    expect(assetAmount(1n, "WBTC", 8)).toBe("< 0.000001 WBTC");
    expect(formatAssetUnits(10, "EURC")).toBe("€10.00");
    expect(isUsdStable("DAI")).toBe(true);
    for (const symbol of ["EURC", "WETH", "wstETH", "XAUT", "WBTC"])
      expect(isUsdStable(symbol)).toBe(false);
  });
  it("shows a stablecoin's amount line to the cent and leaves other tokens as written", () => {
    expect(stableCentsText("300.022558 USDT")).toBe("300.02 USDT");
    // Down, never up: the line doesn't promise more than was received.
    expect(stableCentsText("298.919999 USDC")).toBe("298.91 USDC");
    expect(stableCentsText("200.000012 USDC")).toBe("200.00 USDC");
    expect(stableCentsText("1,993.9 DAI")).toBe("1,993.90 DAI");
    expect(stableCentsText("25000 EURC")).toBe("25,000.00 EURC");
    expect(stableCentsText("0.004 USDC")).toBe("< 0.01 USDC");
    expect(stableCentsText("< 0.000001 USDC")).toBe("< 0.01 USDC");
    expect(stableCentsText("0 USDC")).toBe("0.00 USDC");
    expect(stableCentsText("1.000009 WBTC")).toBe("1.000009 WBTC");
    expect(stableCentsText("0.151234 WETH")).toBe("0.151234 WETH");
    expect(stableCentsText("1993.941604 USDC shares")).toBe(
      "1993.941604 USDC shares",
    );
    expect(stableCentsText("••••")).toBe("••••");
    // The same from token units, without the symbol.
    expect(stableCentsAmount(23_802_007938n, 6, "USDC")).toBe("23,802.00");
    expect(stableCentsAmount(298_939239n, 6, "USDC")).toBe("298.93");
    expect(stableCentsAmount(10n ** 18n + 5n * 10n ** 15n, 18, "DAI")).toBe(
      "1.00",
    );
    expect(stableCentsAmount(4000n, 6, "USDT")).toBe("< 0.01");
    expect(stableCentsAmount(1n, 18, "DAI")).toBe("< 0.01");
    expect(stableCentsAmount(0n, 6, "USDC")).toBe("0.00");
    expect(stableCentsAmount(100_000900n, 8, "WBTC")).toBe("1.000009");
  });
  it("rejects duplicate underlying addresses, incorrect decimals and switched strategies", () => {
    for (const mutation of [
      (c: Config) => {
        c.sealPool!.positions[1].token = c.tokens[0].address;
      },
      (c: Config) => {
        c.sealPool!.positions[3].decimals = 19;
      },
      // XAUT is freezable: never idle. (wstETH, at index 6, has an idle twin.)
      (c: Config) => {
        c.sealPool!.positions[7].id = "0x1";
      },
      (c: Config) => {
        c.sealPool!.positions[4].mode = c.sealPool!.positions[4].mode === "idle" ? "aave" : "idle";
      },
    ]) {
      const c = config();
      mutation(c);
      expect(() => validateConfig(c)).toThrow();
    }
  });
  it("checks onchain policy and prevents custody balances from inventing APY or fees", () => {
    for (const symbol of Object.keys(ASSETS) as TokenSymbol[]) {
      const idle = isIdle(symbol);
      expect(() =>
        assertAssetPolicy(
          symbol,
          idle ? 1 : 0,
          idle ? 0 : 1000,
          idle ? 0 : 0.04,
        ),
      ).not.toThrow();
      expect(() => assertAssetPolicy(symbol, idle ? 0 : 1, 0, 0)).toThrow();
      if (idle) {
        expect(() => assertAssetPolicy(symbol, 1, 1, 0)).toThrow();
        expect(() => assertAssetPolicy(symbol, 1, 0, 0.01)).toThrow();
      }
    }
  });
});
