import assert from "node:assert/strict";
import { test } from "node:test";
import { checkPosition, checkSupply, RAY } from "../support/aave-supply.ts";

test("a scaled deposit can round down twice on its first supply", () => {
  const amount = 200_000_000_000_000_000n;
  const index = 1_100_400_000_000_000_000_000_000_000n;
  const mint = 181_752_090_149_036_713n;
  checkSupply(amount, 0n, mint, index, amount - 2n);
  for (const error of [-1n, 1n]) {
    assert.throws(
      () => checkSupply(amount, 0n, mint + error, index, amount - 2n),
      /mint differs/,
    );
    assert.throws(
      () => checkSupply(amount, 0n, mint, index, amount - 2n + error),
      /balance differs/,
    );
  }
});

test("existing reserve units are revalued at the new index", () => {
  checkSupply(9n, 10n, 16n, (RAY * 3n) / 2n, 24n);
  checkSupply(100n, 0n, 100n, RAY, 100n);
  assert.throws(
    () => checkSupply(1n, 0n, 0n, RAY + 1n, 0n),
    /no scaled balance/,
  );
  assert.throws(() => checkSupply(1n, 0n, 1n, RAY - 1n, 1n), /Invalid/);
});

test("a second depositor buys shares at the current income index", () => {
  // The parent block valued the same ten scaled units at eleven.
  // At the next index the reserve is worth fifteen before the deposit.
  const index = (RAY * 3n) / 2n;
  const issued = 7_312_500n;
  const total = 19_312_500n;
  const check = (shares: bigint, after: bigint, preview: bigint) =>
    checkPosition(9n, index, 10n, 12_000_000n, shares, after, 24n, preview);
  assert.equal(check(issued, total, 9n), 15n);
  assert.throws(() => check(9_750_000n, total, 9n), /issuance/);
  for (const error of [-1n, 1n]) {
    assert.throws(() => check(issued + error, total, 9n), /issuance/);
    assert.throws(() => check(issued, total + error, 9n), /supply/);
    assert.throws(() => check(issued, total, 9n + error), /preview/);
  }
});
