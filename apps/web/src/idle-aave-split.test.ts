import { describe, expect, it } from "vitest";
import { idleAaveSplit, type SplitPosition } from "./idle-aave-split";

const position = (
  symbol: string,
  mode: "idle" | "aave",
  assets: bigint,
  valueUsd?: number,
  decimals = 6,
): SplitPosition => ({ symbol, decimals, mode, assets, valueUsd });

describe("idleAaveSplit", () => {
  it("splits each asset into idle and Aave, with both totals in USD", () => {
    const split = idleAaveSplit([
      position("USDC", "idle", 10_000000n, 10),
      position("USDC", "aave", 15_500000n, 15.5),
      position("WETH", "idle", 0n, undefined, 18),
      position("WETH", "aave", 2n * 10n ** 17n, 700, 18),
    ]);
    expect(split.rows).toEqual([
      {
        symbol: "USDC",
        decimals: 6,
        idle: 10_000000n,
        aave: 15_500000n,
        idleUsd: 10,
        aaveUsd: 15.5,
      },
      {
        symbol: "WETH",
        decimals: 18,
        idle: 0n,
        aave: 2n * 10n ** 17n,
        idleUsd: 0,
        aaveUsd: 700,
      },
    ]);
    expect(split.idleUsd).toBe(10);
    expect(split.aaveUsd).toBe(715.5);
    expect(split.complete).toBe(true);
  });

  it("adds up to the total the overview shows", () => {
    const positions = [
      position("USDC", "idle", 1_250000n, 1.25),
      position("USDT", "aave", 3_000000n, 2.999),
      position("DAI", "idle", 5n * 10n ** 18n, 5.01, 18),
      position("DAI", "aave", 10n ** 18n, 1.002, 18),
    ];
    const split = idleAaveSplit(positions);
    const total = positions.reduce((sum, p) => sum + (p.valueUsd ?? 0), 0);
    expect(split.idleUsd + split.aaveUsd).toBeCloseTo(total, 10);
  });

  it("leaves out assets that hold nothing", () => {
    const split = idleAaveSplit([
      position("USDC", "idle", 0n, 0),
      position("USDC", "aave", 0n),
      position("USDT", "idle", 1n, 0.000001),
    ]);
    expect(split.rows.map((row) => row.symbol)).toEqual(["USDT"]);
  });

  it("is empty, and complete, for an account with nothing deposited", () => {
    expect(idleAaveSplit([])).toEqual({
      rows: [],
      idleUsd: 0,
      aaveUsd: 0,
      complete: true,
    });
  });

  it("marks a side without a price as unknown, never as zero", () => {
    const split = idleAaveSplit([
      position("USDC", "idle", 4_000000n, 4),
      position("XAUT", "aave", 1_000000n, undefined),
      position("XAUT", "idle", 2_000000n, Number.NaN),
    ]);
    const xaut = split.rows.find((row) => row.symbol === "XAUT")!;
    expect(xaut.aave).toBe(1_000000n);
    expect(xaut.aaveUsd).toBeUndefined();
    expect(xaut.idleUsd).toBeUndefined();
    expect(split.idleUsd).toBe(4);
    expect(split.aaveUsd).toBe(0);
    expect(split.complete).toBe(false);
  });
});
