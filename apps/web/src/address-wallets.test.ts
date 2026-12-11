import { expect, it } from "vitest";
import { totalBalances, removeBlocker } from "./address-wallets";

it("totals shares and assets by position across owners", () => {
  expect(totalBalances({ a: { shares: 1n, assets: 2n } }, [
    { a: { shares: 3n, assets: 4n }, b: { shares: 5n, assets: 5n } },
  ])).toEqual({ a: { shares: 4n, assets: 6n }, b: { shares: 5n, assets: 5n } });
});

it("allows removal only after a successful sync with an empty balance", () => {
  expect(removeBlocker(undefined)).toMatch(/sync/);
  expect(removeBlocker({ label: "Savings", balances: { a: { shares: 1n, assets: 1n } } })).toMatch(/Savings still holds money/);
  expect(removeBlocker({ label: "Savings", balances: {} })).toBeUndefined();
});
