import { expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BalanceCard } from "./BalanceCard";
import { AssetList } from "./AssetList";

it("does not describe a synchronizing asset list as an empty account", () => {
  const html = renderToStaticMarkup(
    createElement(AssetList, {
      assets: [],
      holdingsOnly: true,
      loading: true,
      onSelect: () => {},
    }),
  );
  expect(html).toContain('aria-busy="true"');
  expect(html).not.toContain("No assets deposited yet");
  expect(html).not.toContain("0 assets");
});

it("renders a skeleton rather than a zero balance while the private account is unresolved", () => {
  const html = renderToStaticMarkup(
    createElement(BalanceCard, {
      balance: 0,
      fetchedAt: 0,
      holdingsKey: "account",
      status: "",
      loading: true,
    }),
  );
  expect(html).toContain('data-testid="private-balance-skeleton"');
  expect(html).not.toContain("$0.00");
  expect(html).not.toContain(">0.00%");
});
