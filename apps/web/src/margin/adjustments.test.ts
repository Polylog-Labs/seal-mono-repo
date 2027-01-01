import { expect, it } from "vitest";
import { testMarket } from "../../e2e/fixtures/margin-market";
import { marginPair, type MarginSide } from "../../../shared/margin-markets";
import {
  adjustmentAsset,
  debtLimit,
  quoteAdjustment,
  quoteClose,
  quoteOpen,
  WAD,
  type MarginMarket,
  type PositionDetails,
} from "./quotes";
import {
  marginDollars,
  marginValue,
  positionValue,
  tokenUsd,
  USD,
} from "./valuation";

async function opened(
  market: MarginMarket,
  side: MarginSide,
): Promise<PositionDetails> {
  const pair = marginPair(market.network, side);
  const input = market.reserves[pair.input];
  const margin = side === "short" ? 2_000_000000n : WAD;
  const quote = await quoteOpen(market, side, margin, 200);
  return {
    ...quote,
    account: "0xAB",
    funding: "wallet",
    salt: "salt",
    nonce: 3n,
    poolFee: quote.order.poolFee,
    health: (15n * WAD) / 10n,
    eModeCategory: quote.order.eModeCategory,
    netFundingUsd: tokenUsd(margin, input),
  };
}

for (const chain of [1, 8453] as const) {
  it.each(["long", "short", "loop"] as const)(
    "adjusts the combined %s exposure while preserving the original market on " +
      chain,
    async (side) => {
      const m = testMarket(chain);
      const p = await opened(m, side);
      const pair = marginPair(m.network, side);
      const initial = positionValue(m, p);
      // The trade ticket can now be displaying an unrelated pair.
      m.instrument = { base: "EURC", quote: "USDC" };
      expect(adjustmentAsset(m, p, "add")).toBe(pair.collateral);
      expect(adjustmentAsset(m, p, "repay")).toBe(pair.debt);
      expect(adjustmentAsset(m, p, "increase")).toBe(pair.input);
      const increase = await quoteAdjustment(
        m,
        p,
        "increase",
        p.collateral / 10n,
        2n,
        250,
      );
      const identity = {
        account: p.account,
        nonce: p.nonce,
        salt: p.salt,
        collateral: m.reserves[pair.collateral].address,
        debt: m.reserves[pair.debt].address,
      };
      expect(increase.order).toMatchObject({
        ...identity,
        operation: pair.stake ? 7 : 0,
        eModeCategory: 0,
      });
      const after = positionValue(m, {
        ...p,
        collateral: increase.collateral,
        debt: increase.debt,
      });
      expect(Math.abs(after.leverage! - 250)).toBeLessThan(2);
      const repay = p.debt / 4n;
      const reduced = await quoteAdjustment(m, p, "reduce", repay, 2n);
      const { order } = reduced;
      if (!("withdrawAmount" in order))
        throw new Error("Expected a partial exit");
      expect(order).toMatchObject({
        ...identity,
        operation: pair.stake ? 8 : 3,
        flashAmount: repay,
      });
      expect(order.minHealthFactor).toBeGreaterThan(WAD);
      expect(order.minAssetsOut).toBeGreaterThan(0n);
      expect(reduced.proceeds).toBeGreaterThanOrEqual(order.minAssetsOut);
      expect(
        order.maxSwapInput + order.maxProtocolFee + order.minAssetsOut,
      ).toBe(order.withdrawAmount);
      expect(order.maxProtocolFee).toBe(
        (order.withdrawAmount * 2n + 9999n) / 10000n,
      );
      expect(reduced.debt).toBe(p.debt - repay);
      expect(
        positionValue(m, {
          ...p,
          collateral: reduced.collateral,
          debt: reduced.debt,
        }).leverage,
      ).toBeLessThan(initial.leverage!);
      await expect(
        quoteAdjustment(m, p, "reduce", p.debt, 2n),
      ).rejects.toThrow();
      await expect(
        quoteAdjustment(m, p, "increase", p.collateral / 10n, 2n, 180),
      ).rejects.toThrow(/higher target/);
    },
  );
}

it("does not adopt a newer eMode or allow an unsafe swap to withdraw all collateral", async () => {
  const m = testMarket();
  const p = await opened(m, "loop");
  expect(p.eModeCategory).toBe(8);
  await expect(
    quoteAdjustment(
      m,
      { ...p, eModeCategory: undefined },
      "increase",
      WAD,
      2n,
      250,
    ),
  ).rejects.toThrow(/Aave settings/);
  await expect(
    quoteAdjustment(m, { ...p, eModeCategory: 0 }, "increase", WAD, 2n, 600),
  ).rejects.toThrow(/borrowing limit/);
  await expect(
    quoteAdjustment(m, p, "increase", WAD, 2n, 600),
  ).resolves.toBeDefined();
  m.cost = async () => p.collateral;
  await expect(
    quoteAdjustment(m, p, "reduce", p.debt / 2n, 2n),
  ).rejects.toThrow(/safely reduce/);
});

it("allows capped repayment and debt-free closing even if borrowing is unavailable", async () => {
  const m = testMarket();
  const p = await opened(m, "long");
  m.reserves.WETH.frozen = true;
  const cap = debtLimit(p.debt);
  const updated = await quoteAdjustment(m, p, "repay", cap, 2n);
  expect(updated).toMatchObject({
    collateral: p.collateral,
    debt: 0n,
    order: { operation: 2, margin: cap },
  });
  await expect(quoteAdjustment(m, p, "repay", cap + 1n, 2n)).rejects.toThrow();
  await expect(quoteAdjustment(m, p, "add", WAD, 2n)).rejects.toThrow();
  const close = await quoteClose(m, { ...p, debt: updated.debt }, 2n);
  expect(close.maxSwapInput).toBe(0n);
  expect(close.minAssetsOut).toBe(p.collateral - close.maxProtocolFee);
});

it("sums each account once, values current debt, and keeps missing P&L distinct from zero", async () => {
  const m = testMarket();
  const p = await opened(m, "long");
  expect(positionValue(m, p)).toMatchObject({ equity: 1999n * USD, pnl: -USD });
  m.reserves.WETH.price = 2100n * USD;
  const second: PositionDetails = {
    ...p,
    account: "0xCD",
    funding: "seal",
    netFundingUsd: undefined,
  };
  const book = marginValue(m, [p, { ...p, account: "0xab" }, second]);
  expect(book.rows).toHaveLength(2);
  expect(book.equity).toBe(4398n * USD);
  expect(book.rows[0].pnl).toBe(199n * USD);
  expect(marginDollars(book.rows[0].pnl, true)).toBe("+$199.00");
  expect(marginDollars(book.rows[1].pnl, true)).toBe("—");
  expect(marginDollars(0n, true)).toBe("$0.00");
  expect(marginDollars(-1n, true)).toBe("−<$0.01");
  m.reserves.WETH.price = 1000n * USD;
  expect(positionValue(m, p)).toEqual({
    equity: -USD,
    pnl: -2001n * USD,
    leverage: undefined,
  });
});

it("a short gains when the borrowed asset falls and accrual changes equity", async () => {
  const m = testMarket();
  const p = await opened(m, "short");
  const { pnl } = positionValue(m, p);
  m.reserves.WETH.price /= 2n;
  const after = positionValue(m, p);
  expect(after.pnl! - pnl!).toBe(tokenUsd(p.debt, m.reserves.WETH));
  expect(positionValue(m, { ...p, debt: p.debt + WAD / 100n }).equity).toBe(
    after.equity - 10n * USD,
  );
});
