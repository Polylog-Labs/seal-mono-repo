import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { TokenSymbol } from "./assets";
import {
  PRICE_FRESH_AGE,
  PRICE_SAVED_AGE,
  oneReadAtATime,
  type UsdPrices,
} from "./market-data";
import {
  STALE_LEAD,
  portfolioValuation,
  staleRetryDelay,
  type ValuedPosition,
} from "./portfolio-valuation";
import {
  marketRetryDelay,
  mergeMarkets,
  savedVaultRates,
} from "./use-position-markets";
import { BalanceCard } from "./components/BalanceCard";
import { PoolBalanceCard } from "./components/PoolBalanceCard";
import deployment from "../test-support/fork-deployment";
import type { Config } from "./types";

const NOW = Date.UTC(2026, 10, 27, 12);
const ACCOUNT = "11155111:positions-test:account-a";
const USDC_IDLE = "0x8e29DBa407b7A92333F10E77b3B09111fd7a6997";
const USDC_AAVE = "0xE152E125Fb31Badc3703ce8893C1a6122C66d8B4";
const WETH_IDLE = "0x3B0E149eCadE14c01C225aa25529247eF9c8Ddc9";
const WBTC_IDLE = "0xC591DBcB1bf71fe4b5964C7aaBf17601Ac46d79C";

const position = (
  id: string,
  symbol: TokenSymbol,
  decimals: number,
  balance: bigint,
  mode: "idle" | "aave" = "idle",
  apr: number | null = mode === "idle" ? 0 : 0.05,
  rateAt: number | undefined = NOW - 30_000,
): ValuedPosition => ({
  id,
  token: { symbol, decimals, mode },
  balance,
  apr,
  rateAt,
  feeBPS: 0,
});
const quotes = (
  values: Partial<Record<TokenSymbol, number>>,
  updatedAt = NOW - 30_000,
): UsdPrices =>
  Object.fromEntries(
    Object.entries(values).map(([symbol, usd]) => [
      symbol,
      { usd, updatedAt, source: "onchain" },
    ]),
  );
/** 1,000 USDC idle (a direct payment) and 0.5 WETH idle. */
const account = [
  position(USDC_IDLE, "USDC", 6, 1000_000000n),
  position(WETH_IDLE, "WETH", 18, 5n * 10n ** 17n),
];

describe("the Overview's valuation", () => {
  it("is live while every quote and rate is current, and remembers itself", () => {
    const live = portfolioValuation({
      account: ACCOUNT,
      positions: account,
      prices: quotes({ USDC: 1, WETH: 2000 }),
      now: NOW,
    });
    expect(live.kind).toBe("live");
    expect(live.totalUsd).toBe(2000);
    expect(live.ratesKnown).toBe(true);
    expect(live.excluded).toEqual([]);
    // Refresh before the oldest quote ages.
    expect(live.staleAt).toBe(NOW - 30_000 + PRICE_FRESH_AGE);
    expect(live.snapshot).toMatchObject({
      account: ACCOUNT,
      totalUsd: 2000,
      quotes: { USDC: { usd: 1 }, WETH: { usd: 2000 } },
    });
  });

  it("falls back to saved quotes up to PRICE_SAVED_AGE, as an estimate", () => {
    // Six minutes old: past fresh, within saved.
    const aged = quotes({ USDC: 1, WETH: 2000 }, NOW - 6 * 60_000);
    const estimate = portfolioValuation({
      account: ACCOUNT,
      positions: account,
      prices: aged,
      now: NOW,
    });
    expect(estimate.kind).toBe("estimate");
    expect(estimate.totalUsd).toBe(2000);
    expect(estimate.ratesKnown).toBe(true);
    expect(estimate.snapshot).toBeUndefined();
    // Already aged: the refresh is due now.
    expect(estimate.staleAt).toBeLessThanOrEqual(NOW);
    // Past PRICE_SAVED_AGE, never valued before: no dollar guess and no token amounts, the
    // loading state (yield too) until a price arrives.
    const expired = portfolioValuation({
      account: ACCOUNT,
      positions: account,
      prices: quotes({ USDC: 1, WETH: 2000 }, NOW - PRICE_SAVED_AGE - 1),
      now: NOW,
    });
    expect(expired.kind).toBe("loading");
    expect(expired.ratesKnown).toBe(false);
  });

  it("uses the last complete figures once live quotes age past saved ones", () => {
    const first = portfolioValuation({
      account: ACCOUNT,
      positions: account,
      prices: quotes({ USDC: 1, WETH: 2000 }),
      now: NOW,
    });
    const last = first.snapshot!;
    // The live valuation remembers each position's amount, for the account file.
    expect(last.amounts).toEqual({
      [USDC_IDLE]: 1000_000000n,
      [WETH_IDLE]: 5n * 10n ** 17n,
    });
    const later = NOW + 2 * PRICE_SAVED_AGE;
    // The feed is gone and the quotes are long expired: the last live valuation stands.
    const held = portfolioValuation({
      account: ACCOUNT,
      positions: account,
      prices: {},
      last,
      now: later,
    });
    expect(held.kind).toBe("estimate");
    expect(held.totalUsd).toBe(last.totalUsd);
    expect(held.weightedApy).toBe(last.weightedApy);
    expect(held.dailyYieldUsd).toBe(last.dailyYieldUsd);
    expect(held.staleAt).toBe(0);
    // A payment changed the balance: its quotes value the new balance, not the old total.
    const paid = portfolioValuation({
      account: ACCOUNT,
      positions: [position(USDC_IDLE, "USDC", 6, 2000_000000n), account[1]],
      prices: {},
      last,
      now: later,
    });
    expect(paid.kind).toBe("estimate");
    expect(paid.totalUsd).toBe(3000);
    // An asset with no known price at all (a swap bought it): the last total stands for the
    // whole, in USD, with the last known yield.
    const arrived = portfolioValuation({
      account: ACCOUNT,
      positions: [...account, position(WBTC_IDLE, "WBTC", 8, 10n ** 8n)],
      prices: {},
      last,
      now: later,
    });
    expect(arrived.kind).toBe("estimate");
    expect(arrived.totalUsd).toBe(2000);
    expect(arrived.ratesKnown).toBe(true);
    // Another account's figures are never used: it was never valued.
    const other = portfolioValuation({
      account: "11155111:positions-test:account-b",
      positions: account,
      prices: {},
      last,
      now: later,
    });
    expect(other.kind).toBe("loading");
  });

  it("never takes its last figures from balances that weren't the account's yet", () => {
    // Before the balances show they read as zeros: nothing to value, so nothing to remember.
    const empty = portfolioValuation({
      account: ACCOUNT,
      positions: account.map((p) => ({ ...p, balance: 0n })),
      prices: {},
      now: NOW,
    });
    expect(empty.kind).toBe("live");
    expect(empty.snapshot).toBeUndefined();
    // Then the balances arrive with no price: never "$0.00", the loading state.
    const loaded = portfolioValuation({
      account: ACCOUNT,
      positions: account,
      prices: {},
      last: empty.snapshot,
      now: NOW,
    });
    expect(loaded.kind).toBe("loading");
    // A stablecoin priced, WETH not, never valued: never "$1,000.00" alone.
    const partly = portfolioValuation({
      account: ACCOUNT,
      positions: account,
      prices: quotes({ USDC: 1 }),
      now: NOW,
    });
    expect(partly.kind).toBe("loading");
  });

  it("shows no yield before one was ever known, and the last known one after", () => {
    const earning = [
      position(USDC_AAVE, "USDC", 6, 1000_000000n, "aave", 0.05),
      position(WETH_IDLE, "WETH", 18, 5n * 10n ** 17n),
    ];
    const first = portfolioValuation({
      account: ACCOUNT,
      positions: earning,
      prices: quotes({ USDC: 1 }),
      now: NOW,
    });
    expect(first.ratesKnown).toBe(false);
    // Once valued live, its yield is the last known while a price is missing.
    const live = portfolioValuation({
      account: ACCOUNT,
      positions: earning,
      prices: quotes({ USDC: 1, WETH: 2000 }),
      now: NOW,
    }).snapshot!;
    const again = portfolioValuation({
      account: ACCOUNT,
      positions: [...earning, position(WBTC_IDLE, "WBTC", 8, 10n ** 8n)],
      prices: quotes({ USDC: 1 }),
      last: live,
      now: NOW,
    });
    expect(again.ratesKnown).toBe(true);
    expect(again.weightedApy).toBe(live.weightedApy);
    expect(again.dailyYieldUsd).toBe(live.dailyYieldUsd);
  });

  it("keeps the APY from the last read rates while they age, and loads one never read", () => {
    const earning = [
      position(USDC_AAVE, "USDC", 6, 1000_000000n, "aave", 0.05, NOW - 30_000),
    ];
    const live = portfolioValuation({
      account: ACCOUNT,
      positions: earning,
      prices: quotes({ USDC: 1 }),
      now: NOW,
    });
    expect(live.kind).toBe("live");
    // The rate read failed for ten minutes: the same rate, as an estimate.
    const aged = portfolioValuation({
      account: ACCOUNT,
      positions: [{ ...earning[0], rateAt: NOW - 10 * 60_000 }],
      prices: quotes({ USDC: 1 }),
      now: NOW,
    });
    expect(aged.kind).toBe("estimate");
    expect(aged.ratesKnown).toBe(true);
    expect(aged.weightedApr).toBeCloseTo(live.weightedApr, 12);
    expect(aged.staleAt).toBe(NOW - 10 * 60_000 + PRICE_FRESH_AGE);
    // Never read on this device: the total shows, the APY is still loading.
    const unread = portfolioValuation({
      account: ACCOUNT,
      positions: [{ ...earning[0], apr: null, rateAt: undefined }],
      prices: quotes({ USDC: 1 }),
      now: NOW,
    });
    expect(unread.kind).toBe("estimate");
    expect(unread.totalUsd).toBe(1000);
    expect(unread.ratesKnown).toBe(false);
    // With a live valuation before, its rate stands in.
    const remembered = portfolioValuation({
      account: ACCOUNT,
      positions: [{ ...earning[0], apr: null, rateAt: undefined }],
      prices: quotes({ USDC: 1 }),
      last: live.snapshot,
      now: NOW,
    });
    expect(remembered.ratesKnown).toBe(true);
    expect(remembered.weightedApr).toBeCloseTo(live.weightedApr, 12);
  });

  it("leaves out an asset with no price anywhere, and names it", () => {
    const held = [...account, position(WBTC_IDLE, "WBTC", 8, 10n ** 8n)];
    const valued = portfolioValuation({
      account: ACCOUNT,
      positions: held,
      prices: quotes({ USDC: 1, WETH: 2000 }),
      unlisted: ["WBTC"],
      now: NOW,
    });
    expect(valued.kind).toBe("live");
    expect(valued.totalUsd).toBe(2000);
    expect(valued.excluded).toEqual(["WBTC"]);
    // It doesn't hold the refresh schedule either: only priced assets age.
    expect(valued.staleAt).toBe(NOW - 30_000 + PRICE_FRESH_AGE);
    // Unlisted but priced before: valued from that quote rather than left out.
    const known = portfolioValuation({
      account: ACCOUNT,
      positions: held,
      prices: quotes({ USDC: 1, WETH: 2000, WBTC: 80000 }, NOW - 10 * 60_000),
      unlisted: ["WBTC"],
      now: NOW,
    });
    expect(known.excluded).toEqual([]);
    expect(known.totalUsd).toBe(82000);
    // A listed asset with no price yet is not excluded: never valued, the card waits for it.
    const pending = portfolioValuation({
      account: ACCOUNT,
      positions: held,
      prices: quotes({ USDC: 1, WETH: 2000 }),
      now: NOW,
    });
    expect(pending.kind).toBe("loading");
    expect(pending.excluded).toEqual([]);
    // The card names what the total leaves out.
    const html = renderToStaticMarkup(
      createElement(BalanceCard, {
        balance: valued.totalUsd,
        fetchedAt: NOW,
        holdingsKey: "test",
        status: "Sepolia · Private balance",
        totalUsd: true,
        valuationNote: "Excludes WBTC: no USD price available.",
      }),
    );
    expect(html).toContain("$2,000.00");
    expect(html).toContain("Excludes WBTC: no USD price available.");
    expect(html).not.toContain("Valuation unavailable");
  });

  it("values nothing with no account or a locked one, and the card keeps its lock", () => {
    for (const positions of [[], account.map((p) => ({ ...p, balance: 0n }))]) {
      const none = portfolioValuation({
        account: "",
        positions,
        prices: {},
        now: NOW,
      });
      expect(none).toMatchObject({
        kind: "live",
        totalUsd: 0,
        excluded: [],
        ratesKnown: true,
      });
      expect(none.staleAt).toBeUndefined();
    }
    const card = (props: Record<string, unknown>) =>
      renderToStaticMarkup(
        createElement(BalanceCard, {
          balance: 0,
          fetchedAt: 0,
          holdingsKey: "locked",
          status: "Saved on this device · Unlock to see your balance",
          totalUsd: true,
          valuationComplete: true,
          locked: true,
          unavailable: true,
          unavailableLabel: "Balance locked",
          ...props,
        }),
      );
    const locked = card({});
    expect(locked).toContain("Balance locked");
    expect(locked).toContain('class="balance-locked"');
    expect(locked).not.toContain("balance-card-bottom");
    expect(locked).not.toContain("yield-disclosure");
    expect(locked).not.toContain("Valuation unavailable");
    expect(locked).not.toContain("balance-sync");
    expect(card({ unavailableLabel: "Open an account" })).toContain(
      "Open an account",
    );
  });
});

describe("refreshing aged quotes and rates", () => {
  it("asks at once, then backs off to once a minute", () => {
    expect([0, 1, 2, 3, 4, 5, 9].map(staleRetryDelay)).toEqual([
      0, 5_000, 10_000, 20_000, 40_000, 60_000, 60_000,
    ]);
    expect(STALE_LEAD).toBeLessThan(PRICE_FRESH_AGE);
    // Vault rates: every minute, sooner after a failed read.
    expect([0, 1, 2, 5].map(marketRetryDelay)).toEqual([
      60_000, 5_000, 10_000, 60_000,
    ]);
  });

  it("reads one at a time, and once more for a refresh asked meanwhile", async () => {
    const releases: (() => void)[] = [];
    let reads = 0;
    const refresh = oneReadAtATime(
      () =>
        new Promise<void>((resolve) => {
          reads++;
          releases.push(resolve);
        }),
    );
    refresh();
    refresh();
    refresh();
    expect(reads).toBe(1);
    releases[0]();
    await vi.waitFor(() => expect(reads).toBe(2));
    releases[1]();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reads).toBe(2);
  });

  it("keeps a vault's last figures without counting an incomplete read as live", () => {
    const first = mergeMarkets(
      { vaults: {}, fetchedAt: 0 },
      { [USDC_AAVE]: { apr: 0.05, feeBPS: 0, assets: 10n } },
      NOW,
    );
    const failed = mergeMarkets(
      first,
      { [USDC_AAVE]: { apr: null, feeBPS: 0 } },
      NOW + 60_000,
    );
    expect(first.poolComplete).toBe(true);
    expect(failed.poolComplete).toBe(false);
    expect(mergeMarkets(first, {}, NOW).poolComplete).toBe(false);
    expect(failed.vaults[USDC_AAVE]).toEqual({
      apr: 0.05,
      feeBPS: 0,
      rateAt: NOW,
      assets: 10n,
    });
    const read = mergeMarkets(
      failed,
      { [USDC_AAVE]: { apr: 0.06, feeBPS: 0, assets: 11n } },
      NOW + 120_000,
    );
    expect(read.vaults[USDC_AAVE]).toMatchObject({
      apr: 0.06,
      rateAt: NOW + 120_000,
      assets: 11n,
    });
    expect(read.poolComplete).toBe(true);
  });
});

describe("saved public pool data", () => {
  let storage: Map<string, string>;
  beforeEach(() => {
    storage = new Map();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("uses the last total only for its chain and pool, ignoring invalid or unavailable storage", () => {
    const key = `seal:public-pool-balance:v1:${deployment.chainId}:${deployment.pool.toLowerCase()}`;
    const render = (config: Config = deployment) =>
      renderToStaticMarkup(
        createElement(PoolBalanceCard, {
          config,
          assetCount: config.tokens.length,
          markets: { vaults: {}, fetchedAt: 0 },
          prices: {},
          refreshPrices: () => {},
        }),
      );
    const loading = 'data-testid="pool-balance-skeleton"';
    const saved = { totalUsd: 123.45, apr: 0.04, fetchedAt: Date.now() };
    storage.set(key, JSON.stringify(saved));
    expect(render()).toContain("Saved balance");
    expect(render()).toContain("Syncing balance");
    expect(render()).toContain("$123.45");
    expect(render({ ...deployment, chainId: 8453 })).toContain(loading);
    expect(render({ ...deployment, pool: USDC_IDLE })).toContain(loading);
    for (const bad of [
      "not json",
      JSON.stringify({ ...saved, totalUsd: -1 }),
      JSON.stringify({ ...saved, rateAt: saved.fetchedAt + 1 }),
      JSON.stringify({ ...saved, fetchedAt: Date.now() + 60_000 }),
    ]) {
      storage.set(key, bad);
      expect(render()).toContain(loading);
    }
    vi.stubGlobal("localStorage", undefined);
    expect(render()).toContain(loading);
  });

  it("keeps the live Pool total while a failed rate read is retried, without renewing an old rate", () => {
    const fetchedAt = Date.now();
    const { id } = deployment.walletDeployment.positions.find(
      (p) => p.symbol === "USDC" && p.mode === "aave",
    )!;
    const render = (rateAt: number) =>
      renderToStaticMarkup(
        createElement(PoolBalanceCard, {
          config: deployment,
          assetCount: deployment.tokens.length,
          markets: {
            vaults: {
              [id]: { assets: 1000_000000n, feeBPS: 0, apr: 0.05, rateAt },
            },
            fetchedAt,
            poolComplete: true,
          },
          prices: quotes({ USDC: 1 }, fetchedAt),
          refreshPrices: () => {},
        }),
      );
    const recent = render(fetchedAt - 60_000);
    expect(recent).toContain("Syncing balance");
    expect(recent).toContain("5.13%");
    const stale = render(fetchedAt - PRICE_FRESH_AGE);
    expect(stale).toContain("Syncing balance");
    expect(stale).toContain("$1,000.00");
    expect(stale).not.toContain("5.13%");
    expect(render(fetchedAt)).not.toContain("Syncing balance");
  });

  it("are read back up to PRICE_SAVED_AGE, per deployment", () => {
    const config = {
      chainId: 11155111,
      pool: "0x324f203e0720C2b7375c1fB1c32F1F5358c6725d",
      walletDeployment: {
        positions: [{ id: USDC_AAVE }, { id: USDC_IDLE }],
      },
    } as unknown as Config;
    storage.set(
      `seal:public-vault-rates:v1:11155111:${config.pool.toLowerCase()}`,
      JSON.stringify({
        [USDC_AAVE.toLowerCase()]: { apr: 0.05, at: NOW - 10 * 60_000 },
        [USDC_IDLE.toLowerCase()]: { apr: 0, at: NOW - PRICE_SAVED_AGE - 1 },
      }),
    );
    expect(savedVaultRates(config, NOW).vaults).toEqual({
      [USDC_AAVE]: { apr: 0.05, feeBPS: 0, rateAt: NOW - 10 * 60_000 },
    });
    storage.set(
      `seal:public-vault-rates:v1:11155111:${config.pool.toLowerCase()}`,
      "not json",
    );
    expect(savedVaultRates(config, NOW).vaults).toEqual({});
  });
});
