import { expect, it } from "vitest";
import { testMarket } from "../../e2e/fixtures/margin-market";
import { marginPair } from "../../../shared/margin-markets";
import {
  WAD,
  collateralTerms,
  leverageScale,
  netApr,
  openProblem,
  openingLimits,
  projectExposure,
  quoteClose,
  quoteOpen,
  risk,
} from "./quotes";

it("quotes long and short in the selected base, flipping borrowing and liquidation direction", async () => {
  const m = testMarket();
  const long = await quoteOpen(m, "long", WAD, 200);
  expect(long.order.flashAmount).toBe(WAD);
  expect(long.collateral).toBe(2n * WAD);
  expect(long.debt).toBe(2001_000000n);
  expect(risk(m, "long", long.collateral, long.debt).liquidation).toBeLessThan(
    2000,
  );
  const short = await quoteOpen(m, "short", 2000_000000n, 100);
  expect(short.order.debt).toBe(m.network.WETH);
  expect(short.order.collateral).toBe(m.network.USDC);
  expect(short.collateral).toBe(4000_000000n);
  expect(short.debt).toBe((10005n * WAD) / 10000n);
  expect(
    risk(m, "short", short.collateral, short.debt).liquidation,
  ).toBeGreaterThan(2000);
  m.instrument = { base: "USDC", quote: "WETH" };
  const reverse = await quoteOpen(m, "long", 2000_000000n, 200);
  expect(reverse.order).toEqual(short.order);
  expect(projectExposure(m, "long", 2000_000000n, 200, long).debt).toBe(
    short.debt,
  );
});

it("accepts EURC/USDC only in a compatible Aave category and honors reserve restrictions", async () => {
  const m = testMarket();
  m.instrument = { base: "EURC", quote: "USDC" };
  m.reserves.EURC.ltv = m.reserves.USDC.ltv = 0n;
  m.reserves.EURC.threshold = 0n;
  expect(openProblem(m, "long")).toBe("collateral");
  m.modes!.push({
    id: 17,
    ltv: 7500n,
    threshold: 8000n,
    collateral: 1n << 41n,
    borrowable: 1n << 15n,
  });
  expect(openProblem(m, "short")).toBe("collateral");
  expect(
    (await quoteOpen(m, "long", 100_000000n, 180)).order.eModeCategory,
  ).toBe(17);
  expect(collateralTerms(m, "long", m.instrument, 0).ltv).toBe(0n);
  m.reserves.EURC.isolated = true;
  expect(openProblem(m, "long")).toBe("unavailable");
  m.reserves.USDC.isolationBorrow = true;
  expect(openProblem(m, "long")).toBeUndefined();
  for (const field of ["borrow", "active", "flash"] as const) {
    m.reserves.USDC[field] = false;
    expect(openProblem(m, "long")).toBe("unavailable");
    m.reserves.USDC[field] = true;
  }
  m.reserves.EURC.frozen = true;
  expect(openProblem(m, "long")).toBe("unavailable");
});

for (const chain of [1, 8453] as const)
  it(
    "uses Aave limits past 3× and charges the closing fee once on gross collateral, chain " +
      chain,
    async () => {
      const m = testMarket(chain);
      expect(leverageScale(m, "loop")).toBeGreaterThan(750);
      const quote = await quoteOpen(m, "loop", WAD, 750);
      expect(quote.order.operation).toBe(chain === 1 ? 7 : 0);
      expect(quote.order.eModeCategory).toBe(8);
      expect(marginPair(m.network, "loop").input).toBe(
        chain === 1 ? "WETH" : "wstETH",
      );
      expect(quote.order.minHealthFactor).toBeGreaterThan(WAD);
      expect(quote.order.minHealthFactor).toBeLessThan((12n * WAD) / 10n);
      expect(openingLimits(m, quote).allowed).toBe(true);
      expect(netApr(m, quote, 0.023)).toBeCloseTo(7.5 * 0.033 - 6.5 * 0.025, 3);
      expect(projectExposure(m, "loop", 2n * WAD, 750, quote).debt).toBe(
        2n * quote.debt,
      );
      await expect(quoteOpen(m, "loop", WAD, 2000)).rejects.toThrow(
        /borrowing limit/,
      );
      const close = await quoteClose(
        m,
        {
          ...quote,
          account: "account",
          funding: "wallet",
          salt: "salt",
          nonce: 1n,
          health: WAD,
          poolFee: 100,
        },
        2n,
      );
      expect(close.operation).toBe(chain === 1 ? 8 : 4);
      expect(close.maxProtocolFee).toBe(
        (quote.collateral * 10001n * 2n + 99999999n) / 100000000n,
      );
      expect(
        close.minAssetsOut + close.maxProtocolFee + close.maxSwapInput,
      ).toBe(quote.collateral);
    },
  );

it("uses the least expensive available direct V3 pool and rejects unrouteable positions", async () => {
  const m = testMarket();
  m.tiers = async () => [100, 500, 3000];
  const cost = m.cost;
  m.cost = async (a, b, n, f) => {
    if (f === 100) throw new Error("Illiquid pool");
    return (await cost(a, b, n, f)) + BigInt(f);
  };
  const quote = await quoteOpen(m, "long", WAD, 310);
  expect(quote.order.poolFee).toBe(500);
  m.tiers = async () => [];
  await expect(quoteOpen(m, "long", WAD, 310)).rejects.toThrow(
    /No liquid market/,
  );
  await expect(quoteOpen(m, "short", WAD, 99)).rejects.toThrow(/leverage/);
});
