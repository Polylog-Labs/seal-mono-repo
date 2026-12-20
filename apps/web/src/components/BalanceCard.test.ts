import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BalanceCard } from "./BalanceCard";

it("renders a saved value immediately while refresh and yield animation are paused", () => {
  const html = renderToStaticMarkup(
    createElement(BalanceCard, {
      balance: 12500,
      holdingsKey: "saved-account",
      fetchedAt: Date.now() - 60000,
      paused: true,
      fresh: false,
      status: "Saved balance · checking chain",
      apr: 0.05,
      valuationNote: "Saved estimate",
    }),
  );
  expect(html).toContain('data-testid="private-balance"');
  expect(html).toContain("$12,500.00");
  expect(html).not.toContain('data-testid="private-balance-skeleton"');
  expect(html).toContain("Saved estimate");
});
it("does not hold known principal behind a missing yield rate", () => {
  const html = renderToStaticMarkup(
    createElement(BalanceCard, {
      balance: 20,
      holdingsKey: "saved-account",
      fetchedAt: Date.now(),
      status: "Checking yield",
      fresh: false,
    }),
  );
  expect(html).toContain("$20.00");
  expect(html).not.toContain('data-testid="private-balance-skeleton"');
});
it("keeps missing or locked balances distinct from a verified zero", () => {
  for (const props of [
    { loading: true },
    { unavailable: true },
    { hidden: true },
  ]) {
    const html = renderToStaticMarkup(
      createElement(BalanceCard, {
        balance: 0,
        holdingsKey: "account",
        fetchedAt: Date.now(),
        status: "Checking",
        ...props,
      }),
    );
    expect(html).not.toContain("$0.00");
  }
});
describe("an open account's sync", () => {
  const card = (props: Partial<Parameters<typeof BalanceCard>[0]>) =>
    renderToStaticMarkup(
      createElement(BalanceCard, {
        balance: 25,
        holdingsKey: "account",
        fetchedAt: Date.now(),
        status: "Sepolia · Saved balance",
        ...props,
      }),
    );
  const badge = 'data-testid="balance-sync"';

  it("puts a Syncing badge with turning arrows beside the balance, also while it loads", () => {
    for (const html of [
      card({ sync: "syncing" }),
      card({ sync: "syncing", loading: true }),
    ]) {
      expect(html).toContain(badge);
      expect(html).toContain('class="balance-figure"');
      expect(html).toContain("rate-refreshing");
      expect(html).toContain("Syncing</span>");
      // The status line has no dot of its own meanwhile.
      expect(html).not.toContain("status-dot");
    }
  });

  it("holds a steady coloured dot once synced, and a grey one for saved figures", () => {
    const synced = card({ sync: "synced" });
    expect(synced).not.toContain(badge);
    expect(synced).toContain('class="status-dot "');
    const saved = card({ sync: "saved" });
    expect(saved).not.toContain(badge);
    expect(saved).toContain('class="status-dot idle"');
  });

  it("shows no badge on a locked card, or on a card without an account's sync", () => {
    expect(card({ sync: "syncing", locked: true })).not.toContain(badge);
    expect(card({})).not.toContain(badge);
    expect(card({})).not.toContain("balance-figure");
  });
});
