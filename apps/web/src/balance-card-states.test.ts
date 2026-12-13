import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { TokenSymbol } from "./assets";
import { PRICE_SAVED_AGE, type UsdPrices } from "./market-data";
import {
  balanceCardValuation,
  portfolioValuation,
  type CompleteValuation,
  type ValuedPosition,
} from "./portfolio-valuation";
import { valuePortfolio } from "./prices";
import { balanceSync } from "./overview-status";
import { BalanceCard } from "./components/BalanceCard";
import { fromSavedValuation, toSavedValuation } from "./account-valuation";

/**
 * Every combination of what the Overview's balance card is given, rendered as PositionApp renders
 * it: an open account's card is never "Valuation unavailable" (nor "USD total unavailable") and
 * never a total in token amounts. Once its balances show it is in USD, the live total or the last
 * known balance (from the account file) with the Syncing badge; only an account never valued keeps
 * its loading state, syncing, until a first price. Its APY and daily estimate are figures or a
 * skeleton, never "—".
 */

const NOW = Date.UTC(2026, 10, 28, 12);
const ACCOUNT = "11155111:positions-test:account-a";
const USDC_IDLE = "0x8e29DBa407b7A92333F10E77b3B09111fd7a6997";
const USDC_AAVE = "0xE152E125Fb31Badc3703ce8893C1a6122C66d8B4";
const WETH_IDLE = "0x3B0E149eCadE14c01C225aa25529247eF9c8Ddc9";
const DAI_AAVE = "0x2A392DEfB6c98a2FbEbE6F03e5451EFD3EdA1c09";
const WBTC_IDLE = "0xC591DBcB1bf71fe4b5964C7aaBf17601Ac46d79C";

type Rates = "missing" | "aged" | "fresh";
const position = (
  id: string,
  symbol: TokenSymbol,
  decimals: number,
  balance: bigint,
  mode: "idle" | "aave",
  rates: Rates,
): ValuedPosition => ({
  id,
  token: { symbol, decimals, mode },
  balance,
  apr: mode === "idle" ? 0 : rates === "missing" ? null : 0.05,
  rateAt:
    rates === "missing"
      ? undefined
      : rates === "aged"
        ? NOW - 20 * 60_000
        : NOW - 30_000,
  feeBPS: 0,
});

/** What the account holds: idle only, earning, and several assets (DAI and WBTC added later). */
const holdings = {
  idle: (rates: Rates) => [
    position(USDC_IDLE, "USDC", 6, 1000_000000n, "idle", rates),
    position(WETH_IDLE, "WETH", 18, 5n * 10n ** 17n, "idle", rates),
  ],
  earning: (rates: Rates) => [
    position(USDC_AAVE, "USDC", 6, 1000_000000n, "aave", rates),
  ],
  several: (rates: Rates) => [
    position(USDC_IDLE, "USDC", 6, 250_000000n, "idle", rates),
    position(USDC_AAVE, "USDC", 6, 750_000000n, "aave", rates),
    position(WETH_IDLE, "WETH", 18, 5n * 10n ** 17n, "idle", rates),
    position(DAI_AAVE, "DAI", 18, 300n * 10n ** 18n, "aave", rates),
    position(WBTC_IDLE, "WBTC", 8, 10n ** 6n, "idle", rates),
  ],
};
const USD: Record<string, number> = {
  USDC: 1,
  WETH: 2000,
  DAI: 1,
  WBTC: 80000,
};
/** Quotes for every asset at an age, or only stablecoins (the on-chain $1 fallback), or none. */
const priceCases: Record<string, UsdPrices> = {
  missing: {},
  stablesOnly: {
    USDC: { usd: 1, updatedAt: NOW - 10_000 },
    DAI: { usd: 1, updatedAt: NOW - 10_000 },
  },
  expired: Object.fromEntries(
    Object.entries(USD).map(([s, usd]) => [
      s,
      { usd, updatedAt: NOW - PRICE_SAVED_AGE - 60_000 },
    ]),
  ),
  aged: Object.fromEntries(
    Object.entries(USD).map(([s, usd]) => [
      s,
      { usd, updatedAt: NOW - 6 * 60_000 },
    ]),
  ),
  fresh: Object.fromEntries(
    Object.entries(USD).map(([s, usd]) => [
      s,
      { usd, updatedAt: NOW - 10_000 },
    ]),
  ),
};

const DEPLOYMENT = { chainId: 11155111, deploymentId: "positions-test" };
const META = [
  { id: USDC_IDLE, symbol: "USDC", decimals: 6 },
  { id: USDC_AAVE, symbol: "USDC", decimals: 6 },
  { id: WETH_IDLE, symbol: "WETH", decimals: 18 },
  { id: DAI_AAVE, symbol: "DAI", decimals: 18 },
  { id: WBTC_IDLE, symbol: "WBTC", decimals: 8 },
];

/**
 * A last live valuation of the same holdings, as the account file keeps it and reads it back: a
 * month old (any age counts).
 */
function lastValuation(positions: ValuedPosition[]): CompleteValuation {
  const live = portfolioValuation({
    account: ACCOUNT,
    positions: positions.map((p) => ({
      ...p,
      apr: p.apr ?? 0.04,
      rateAt: NOW,
    })),
    prices: priceCases.fresh,
    now: NOW,
  });
  const saved = toSavedValuation(
    live.snapshot!,
    META,
    DEPLOYMENT,
    NOW - 30 * 24 * 3_600_000,
  );
  return fromSavedValuation(saved, ACCOUNT, DEPLOYMENT)!;
}

const FORBIDDEN = ["Valuation unavailable", "USD total unavailable"];
/** A total written as token amounts ("1,000 USDC + 0.5 WETH"): never on an open account's card. */
const TOKEN_AMOUNTS =
  /[\d.,]+ (USDC|USDT|WETH|DAI|WBTC|wstETH|EURC|PYUSD|XAUT)\b/;

/** The account card as PositionApp builds it, for an open account. */
function accountCard({
  positions,
  prices,
  last,
  shown,
  syncing,
  hidden,
  synced,
}: {
  positions: ValuedPosition[];
  prices: UsdPrices;
  last?: CompleteValuation;
  shown: boolean;
  syncing: boolean;
  hidden: boolean;
  synced: boolean;
}) {
  // Before balances show, they read as zeros.
  const held = portfolioValuation({
    account: ACCOUNT,
    positions: shown
      ? positions
      : positions.map((p) => ({ ...p, balance: 0n })),
    prices,
    last,
    now: NOW,
  });
  const figures = balanceCardValuation(held, { open: true, shown });
  const syncedAt = synced ? NOW - 5_000 : 0;
  const html = renderToStaticMarkup(
    createElement(BalanceCard, {
      balance: figures.balance,
      totalUsd: true,
      testnet: true,
      fetchedAt: syncedAt,
      holdingsKey: "0xaccount",
      hidden,
      onToggle: () => {},
      valuationComplete: figures.valuationComplete,
      ratesLoading: figures.ratesLoading,
      unavailable: figures.unavailable,
      loading: !shown && syncing,
      paused: !syncedAt,
      locked: false,
      unavailableLabel: syncing ? "Syncing balances…" : "Balance unavailable",
      balanceLabel: "Your total balance · Reference USD",
      apr: figures.apr,
      netApy: figures.netApy,
      dailyYieldUsd: figures.dailyYieldUsd,
      sync: figures.refreshing
        ? "syncing"
        : balanceSync({ open: true, syncing, shown, syncedAt }),
      status: shown
        ? syncedAt && !syncing
          ? "Sepolia · Private balance"
          : "Sepolia · Saved balance"
        : "Private account open on this device",
    }),
  );
  return { html, held, figures };
}

function* cases(rates: Rates, priceCase: string, prices: UsdPrices) {
  for (const [holding, make] of Object.entries(holdings)) {
    const positions = make(rates);
    const last = lastValuation(positions);
    for (const remembered of [false, true])
      for (const shown of [false, true])
        for (const syncing of [false, true])
          for (const hidden of [false, true])
            for (const synced of [false, true]) {
              yield {
                name: `${holding}, rates ${rates}, prices ${priceCase}, ${remembered ? "valued before" : "never valued"}, ${shown ? "balance saved" : "no saved balance"}, ${syncing ? "syncing" : "idle"}, ${hidden ? "hidden" : "shown"}, ${synced ? "synced" : "not synced"}`,
                positions,
                prices,
                last: remembered ? last : undefined,
                shown,
                syncing,
                hidden,
                synced,
              };
            }
  }
}

describe("the Overview's balance card for an open account", () => {
  // One case per price case and rate state (independently timed), each over every account state.
  describe.each(Object.entries(priceCases))(
    "%s prices",
    (priceCase, prices) => {
      it.each(["missing", "aged", "fresh"] as const)(
        "is never 'Valuation unavailable' nor token amounts with %s rates",
        (rates) => {
          let count = 0;
          for (const input of cases(rates, priceCase, prices)) {
            count++;
            const { html, held, figures } = accountCard(input);
            for (const text of FORBIDDEN)
              expect(html, `${input.name}: ${text}`).not.toContain(text);
            expect(html, input.name).not.toMatch(TOKEN_AMOUNTS);
            if (!input.shown) {
              // No balance known at all yet: the sync's skeleton, or the retry's label. Not a valuation.
              expect(html, input.name).toMatch(
                input.syncing
                  ? /private-balance-skeleton/
                  : input.hidden
                    ? /••••/
                    : /Balance unavailable/,
              );
              continue;
            }
            if (held.kind === "loading") {
              // Only an account never valued waits for its first price: the skeleton, syncing.
              expect(input.last, input.name).toBeUndefined();
              if (!input.hidden)
                expect(html, input.name).toContain("private-balance-skeleton");
              expect(html, input.name).toContain('data-testid="balance-sync"');
            } else {
              // USD only: the live total, or the last known balance with the Syncing badge.
              expect(html, input.name).not.toContain(
                "private-balance-skeleton",
              );
              if (input.hidden) expect(html, input.name).toContain("••••");
              else expect(html, input.name).toMatch(/\$[\d,]+\.\d\d/);
              if (held.kind === "estimate")
                expect(html, input.name).toContain(
                  'data-testid="balance-sync"',
                );
            }
            // The APY and the daily estimate: figures, or a skeleton while none was ever known.
            expect(html, input.name).not.toMatch(/<strong>—<\/strong>/);
            if (input.last)
              expect(figures.ratesLoading, input.name).toBe(false);
          }
          expect(count).toBe(3 * 2 * 2 * 2 * 2 * 2);
        },
      );

      it("shows the last known balance in USD whenever the account file holds one", () => {
        for (const rates of ["missing", "aged", "fresh"] as const)
          for (const input of cases(rates, priceCase, prices)) {
            if (!input.shown || !input.last) continue;
            const { held, figures } = accountCard(input);
            expect(held.kind, input.name).not.toBe("loading");
            expect(figures.valuationComplete, input.name).toBe(true);
            expect(figures.balance, input.name).toBeGreaterThan(0);
          }
      });
    },
  );

  it("waits in its loading state, syncing, only while never valued, then shows USD", () => {
    const never = accountCard({
      positions: holdings.several("fresh"),
      prices: priceCases.stablesOnly,
      shown: true,
      syncing: true,
      hidden: false,
      synced: false,
    });
    expect(never.held.kind).toBe("loading");
    expect(never.html).toContain("private-balance-skeleton");
    expect(never.html).toContain("Syncing");
    expect(never.html).not.toContain("$1,300.00");
    const priced = accountCard({
      positions: holdings.several("fresh"),
      prices: priceCases.fresh,
      shown: true,
      syncing: false,
      hidden: false,
      synced: true,
    });
    expect(priced.held.kind).toBe("live");
    expect(priced.html).toContain("$3,100.00");
  });
});

describe("the balance card's own props", () => {
  it("have no 'Valuation unavailable' text left for any caller", () => {
    const flags = [
      "valuationComplete",
      "unavailable",
      "hidden",
      "pool",
      "disconnected",
      "locked",
      "loading",
      "ratesLoading",
    ] as const;
    for (let mask = 0; mask < 2 ** flags.length; mask++) {
      const props = Object.fromEntries(
        flags.map((flag, i) => [flag, Boolean(mask & (1 << i))]),
      );
      const html = renderToStaticMarkup(
        createElement(BalanceCard, {
          balance: mask % 3 ? 1234.5 : 0,
          fetchedAt: NOW,
          holdingsKey: "props",
          status: "Sepolia · Private balance",
          ...props,
        }),
      );
      for (const text of FORBIDDEN)
        expect(html, JSON.stringify(props)).not.toContain(text);
      expect(html, JSON.stringify(props)).not.toMatch(TOKEN_AMOUNTS);
    }
  });
});

describe("the pool's balance card", () => {
  it("shows a skeleton until it can show a whole USD total", () => {
    for (const [priceCase, prices] of Object.entries(priceCases))
      for (const inventoryReady of [false, true])
        for (const loading of [false, true]) {
          const pooled = valuePortfolio(
            holdings.several("fresh").map((p) => ({
              ...p,
              balance: inventoryReady ? p.balance : 0n,
            })),
            prices,
            NOW,
          );
          const html = renderToStaticMarkup(
            createElement(BalanceCard, {
              pool: true,
              testnet: true,
              balance: pooled.totalUsd,
              balanceLabel: "Vault assets · Reference USD",
              apr:
                inventoryReady && pooled.ratesComplete
                  ? pooled.weightedApr
                  : undefined,
              holdingsKey: "pool",
              fetchedAt: NOW,
              status: "Sepolia · Live vault balances",
              valuationComplete: pooled.complete,
              unavailable: !inventoryReady,
              loading: loading && !inventoryReady,
            }),
          );
          for (const text of FORBIDDEN)
            expect(html, `pool, prices ${priceCase}`).not.toContain(text);
          expect(html).toContain(
            inventoryReady && pooled.complete
              ? 'data-testid="pool-balance"'
              : 'data-testid="pool-balance-skeleton"',
          );
        }
  });
});
