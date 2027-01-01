import { assert, test } from "vitest";
import { estimateTrade } from "../shared/trade-calculator.ts";

const example = {
  direction: "long" as const,
  marginValue: 1000,
  entryPrice: 3000,
  expectedPrice: 3600,
  leverage: 2,
};
const close = (actual: number, expected: number) =>
  assert.ok(Math.abs(actual - expected) < 1e-8, `${actual} != ${expected}`);

test("a 20% WETH move at 2× gives a 40% return on the entered USDC margin value", () => {
  const long = estimateTrade(example)!;
  assert.strictEqual(long.status, "ready");
  close(long.result.marginValue, 1000);
  close(long.result.notional, 2000);
  close(long.result.expected.pnl, 400);
  close(long.result.expected.returnOnMargin, 0.4);
  close(long.result.liquidationPrice!, 1000 / ((2000 / 3000) * 0.83));
  const short = estimateTrade({
    ...example,
    direction: "short",
    expectedPrice: 2400,
  })!;
  assert.strictEqual(short.status, "ready");
  close(short.result.marginValue, 1000);
  close(short.result.expected.pnl, 400);
  close(short.result.expected.returnOnMargin, 0.4);
  close(short.result.liquidationPrice!, 3510);
});

test("liquidation is flagged before displaying an unreachable target return", () => {
  assert.strictEqual(
    estimateTrade({ ...example, expectedPrice: 1500 })?.status,
    "liquidation-before-target",
  );
  assert.strictEqual(
    estimateTrade({ ...example, direction: "short" })?.status,
    "liquidation-before-target",
  );
  const noDebt = estimateTrade({
    ...example,
    leverage: 1,
    expectedPrice: 1500,
  })!;
  assert.strictEqual(noDebt.status, "ready");
  assert.strictEqual(noDebt.result.liquidationPrice, undefined);
  close(noDebt.result.expected.pnl, -500);
});

test("the last selectable short step is healthy at entry", () => {
  const short = {
    ...example,
    direction: "short" as const,
    expectedPrice: 2400,
  };
  const top = estimateTrade({ ...short, leverage: 3.5 })!;
  assert.strictEqual(top.status, "ready");
  assert.ok(top.result.liquidationPrice! > short.entryPrice);
  close(top.result.expected.pnl, 700);
  for (const leverage of [3.6, 4, 5])
    assert.strictEqual(estimateTrade({ ...short, leverage }), undefined);
  assert.strictEqual(
    estimateTrade({ ...example, leverage: 5 })?.status,
    "ready",
  );
});

test("invalid, overflowing and unavailable leverage scenarios are rejected", () => {
  for (const changes of [
    { marginValue: 0 },
    { marginValue: -1 },
    { marginValue: Infinity },
    { entryPrice: 0 },
    { expectedPrice: Number.NaN },
    { expectedPrice: -1 },
    { leverage: 0.9 },
    { leverage: 5.1 },
    { leverage: Infinity },
    { marginValue: Number.MAX_VALUE, leverage: 5 },
    { marginValue: 1, entryPrice: 1, expectedPrice: 1e308, leverage: 1 },
  ])
    assert.strictEqual(estimateTrade({ ...example, ...changes }), undefined);
});
