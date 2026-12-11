import { expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { accountBalanceView } from "./account-balance-view";
import { BalanceCard } from "./components/BalanceCard";
import type { TokenConfig } from "./types";
const token = { symbol: "USDC", decimals: 6 } as TokenConfig;
const base = {
  connected: true,
  synchronized: true,
  error: "",
  recoveryBlocked: false,
  pricesLoading: false,
  prices: {},
  livePrices: {},
  now: Date.now(),
};
const display = (balance: bigint) => ({
  fetchedAt: base.now,
  tokens: [{ token, balance, shares: balance, apr: null, feeBPS: 0 }],
});
const render = (input: Parameters<typeof accountBalanceView>[0]) =>
  renderToStaticMarkup(
    createElement(BalanceCard, {
      ...accountBalanceView(input),
      holdingsKey: "test",
    }),
  );

it("shows a verified empty new account as $0.00 without prices or yield", () => {
  const html = render({ ...base, display: display(0n), pricesLoading: true });
  expect(html).toContain("$0.00");
  expect(html).toContain("No assets deposited yet");
  expect(html).not.toContain("Valuation unavailable");
  expect(html).not.toContain("private-balance-skeleton");
});
it("never confuses failed discovery or an existing unpriced balance with zero", () => {
  const failed = render({ ...base, error: "History gap" });
  expect(failed).toContain("Balance not synced");
  expect(failed).not.toContain("Saved account balance");
  expect(failed).not.toContain("$0.00");
  // An unpriced balance keeps its loading state: never "unavailable", never a token amount.
  const unpriced = render({ ...base, display: display(5000000n) });
  expect(unpriced).toContain("private-balance-skeleton");
  expect(unpriced).not.toContain("5 USDC");
  expect(unpriced).not.toContain("Valuation unavailable");
  expect(unpriced).not.toContain("USD total unavailable");
  expect(unpriced).not.toContain("$0.00");
});
it("keeps saved funds visible and pauses yield during a failed refresh", () => {
  const view = accountBalanceView({
    ...base,
    display: display(5000000n),
    prices: { USDC: { usd: 1, updatedAt: base.now } },
    error: "offline",
  });
  expect(view.balance).toBe(5);
  expect(view.unavailable).toBe(false);
  expect(view.paused).toBe(true);
  expect(view.valuationNote).toContain("Saved account balance");
});
