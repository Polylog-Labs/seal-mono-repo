import { useEffect, useRef, useState } from "react";
import { isIdle, type AssetMode, type TokenSymbol } from "./assets";
import {
  PRICE_FRESH_AGE,
  PRICE_SAVED_AGE,
  parseMarketQuotes,
  type UsdPrices,
} from "./market-data";
import { valuePortfolio } from "./prices";

/**
 * The Overview's total for an open account, in USD only:
 * - "live": every held asset priced from a quote younger than PRICE_FRESH_AGE, and every earning
 *   position's rate read as recently: the live estimated balance;
 * - "estimate": the last known balance, shown with the Syncing badge while quotes and rates
 *   refresh. The current balances (as saved in the account, or as synced) at the newest known
 *   prices: quotes saved up to PRICE_SAVED_AGE, else those of the last live valuation (`last`, kept
 *   in the account file whatever their age), so a balance that changed since still moves it. When
 *   a held asset has no known price at all, the last valuation's own total stands in for the whole;
 * - "loading": the account was never valued (no `last`) and a held asset has no price yet. The
 *   card keeps its loading skeleton, with the Syncing badge, until a price arrives. Never token
 *   amounts.
 * A held asset the price source has no price for at all (`unlisted`) is left out of the total
 * and named in `excluded`.
 */

/** One position of the account, as the Overview values it. */
export interface ValuedPosition {
  /** The position's vault: its rate is remembered under it. */
  id: string;
  token: { symbol: TokenSymbol; decimals: number; mode?: AssetMode };
  balance: bigint;
  /** The vault's last rate read (null while none was), read at `rateAt`. */
  apr: number | null;
  rateAt?: number;
  feeBPS: number;
}

/** A live valuation, kept to fall back on once its quotes or rates age (see account-valuation). */
export interface CompleteValuation {
  /** Whose: the account and deployment it valued. */
  account: string;
  /** When it was valued, once kept in the account file. */
  savedAt?: number;
  totalUsd: number;
  weightedApr: number;
  weightedApy: number;
  dailyYieldUsd: number;
  /** The quotes and rates it used, to value changed balances the same way. */
  quotes: UsdPrices;
  rates: Record<string, number>;
  /** Each held position's amount when valued, in the asset's units, by position. */
  amounts?: Record<string, bigint>;
}

export interface PortfolioValuation extends ReturnType<typeof valuePortfolio> {
  kind: "live" | "estimate" | "loading";
  /** The APY and the daily estimate can show: from current rates, or the last known figures. */
  ratesKnown: boolean;
  /** Held assets with no price anywhere, left out of the total. */
  excluded: TokenSymbol[];
  /** When the first quote or rate it used ages (already past while estimating or loading):
   * refresh by then. Undefined with nothing held to value. */
  staleAt?: number;
  /** This valuation, to keep while it is live. Only for one that valued something held. */
  snapshot?: CompleteValuation;
}

const fresh = (at: number | undefined, now: number) =>
  at !== undefined && at <= now + 30_000 && now - at < PRICE_FRESH_AGE;

export function portfolioValuation({
  account,
  positions,
  prices,
  unlisted = [],
  last,
  now = Date.now(),
}: {
  account: string;
  positions: readonly ValuedPosition[];
  prices: UsdPrices;
  unlisted?: readonly TokenSymbol[];
  /** The last live valuation (the account file's); ignored unless it is `account`'s. */
  last?: CompleteValuation;
  now?: number;
}): PortfolioValuation {
  const previous = last?.account === account ? last : undefined;
  // Every quote still usable as an estimate: saved ones up to PRICE_SAVED_AGE, else the last
  // live valuation's, whatever their age.
  const saved = parseMarketQuotes(prices, now, PRICE_SAVED_AGE);
  const known = (symbol: TokenSymbol) =>
    saved[symbol] ?? previous?.quotes[symbol];
  const held = positions.filter((p) => p.balance > 0n);
  const excluded = [
    ...new Set(
      held
        .map((p) => p.token.symbol)
        .filter((symbol) => unlisted.includes(symbol) && !known(symbol)),
    ),
  ];
  const priced = positions.filter((p) => !excluded.includes(p.token.symbol));
  const pricedHeld = priced.filter((p) => p.balance > 0n);
  const earning = (p: ValuedPosition) => !isIdle(p.token);
  // When the first input in use stops being current: a missing one already has.
  const ages = pricedHeld.flatMap((p) => [
    (prices[p.token.symbol]?.updatedAt ?? -Infinity) + PRICE_FRESH_AGE,
    ...(earning(p) ? [(p.rateAt ?? -Infinity) + PRICE_FRESH_AGE] : []),
  ]);
  const staleAt = ages.length ? Math.max(0, Math.min(...ages)) : undefined;
  const result = (
    kind: PortfolioValuation["kind"],
    valued: ReturnType<typeof valuePortfolio>,
    extra: Partial<PortfolioValuation> = {},
  ): PortfolioValuation => ({
    ...valued,
    kind,
    ratesKnown: valued.ratesComplete,
    excluded,
    staleAt,
    ...extra,
  });

  // (a) Live: fresh quotes and fresh rates.
  const live = valuePortfolio(
    priced.map((p) => ({
      ...p,
      apr: fresh(p.rateAt, now) || !earning(p) ? p.apr : null,
    })),
    prices,
    now,
  );
  if (live.complete && live.ratesComplete) {
    if (!pricedHeld.length) return result("live", live);
    const quotes: UsdPrices = {};
    const amounts: Record<string, bigint> = {};
    for (const p of pricedHeld) {
      if (prices[p.token.symbol])
        quotes[p.token.symbol] = prices[p.token.symbol];
      amounts[p.id] = p.balance;
    }
    const rates: Record<string, number> = {};
    for (const p of priced) if (p.apr !== null) rates[p.id] = p.apr;
    return result("live", live, {
      snapshot: {
        account,
        totalUsd: live.totalUsd,
        weightedApr: live.weightedApr,
        weightedApy: live.weightedApy,
        dailyYieldUsd: live.dailyYieldUsd,
        quotes,
        rates,
        amounts,
      },
    });
  }

  // (b) The last known balance: the current balances at the newest known quotes and rates.
  const estimateQuotes: UsdPrices = {};
  for (const p of priced) {
    const quote = known(p.token.symbol);
    // Valued as an estimate whatever its age: stamped now so none is refused for it.
    if (quote) estimateQuotes[p.token.symbol] = { ...quote, updatedAt: now };
  }
  const estimate = valuePortfolio(
    priced.map((p) => ({ ...p, apr: p.apr ?? previous?.rates[p.id] ?? null })),
    estimateQuotes,
    now,
  );
  if (estimate.complete) return result("estimate", estimate);
  // A held asset with no known price (new since the last valuation): its own total stands in.
  if (previous)
    return result("estimate", estimate, {
      totalUsd: previous.totalUsd,
      weightedApr: previous.weightedApr,
      weightedApy: previous.weightedApy,
      dailyYieldUsd: previous.dailyYieldUsd,
      ratesKnown: true,
    });
  // (c) Never valued, and a price is missing: the loading state until one arrives, yield too.
  return result("loading", estimate, { ratesKnown: false });
}

/**
 * The account balance card's figures from its valuation (`BalanceCard` props), in USD only. Once
 * balances show (`shown`): the live total, or the last known balance with `refreshing` (the
 * Syncing badge); only an account never valued shows the loading skeleton (with the badge) until a
 * price arrives. The APY and the daily estimate show their figures (current or last known), or a
 * skeleton while none was ever known: never "—" for a price.
 */
export function balanceCardValuation(
  held: PortfolioValuation,
  { open, shown }: { open: boolean; shown: boolean },
) {
  const valued = held.kind !== "loading";
  const projected = open && valued && held.ratesKnown;
  return {
    balance: held.totalUsd,
    valuationComplete: valued,
    ratesLoading: shown && !projected,
    apr: projected ? held.weightedApr : undefined,
    netApy: projected ? held.weightedApy : undefined,
    dailyYieldUsd: projected ? held.dailyYieldUsd : undefined,
    /** No balance is known yet: none saved, none synced. */
    unavailable: !shown,
    /** The shown total isn't live (an aged or missing quote or rate): it is refreshing. */
    refreshing: shown && held.kind !== "live",
  };
}

/** After `attempts` refreshes that left a quote or rate aged: at once, then 5 s doubling to a
 * minute, so a source that stays down is asked about once a minute. */
export const staleRetryDelay = (attempts: number) =>
  attempts ? Math.min(60_000, 5_000 * 2 ** (attempts - 1)) : 0;
/** How long before a quote or rate ages its refresh is asked for, so it rarely shows aged. */
export const STALE_LEAD = 30_000;

/**
 * Calls `refresh` when the valuation's inputs age (`staleAt`, a little before), and again on a
 * bounded backoff while they stay aged. The re-render it causes lets the valuation see the time.
 * Just enabled (`staleAt` was undefined), the sources are reading already: the first forced
 * refresh waits one backoff step for them.
 */
export function useRefreshWhenStale(
  staleAt: number | undefined,
  refresh: () => void,
) {
  const attempts = useRef(1);
  const latest = useRef(refresh);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    latest.current = refresh;
  }, [refresh]);
  useEffect(() => {
    if (staleAt === undefined) {
      attempts.current = 1;
      return;
    }
    const due = staleAt - STALE_LEAD;
    const now = Date.now();
    if (due > now) attempts.current = 0;
    const timer = setTimeout(
      () => {
        attempts.current++;
        latest.current();
        setTick((n) => n + 1);
      },
      Math.max(due - now, staleRetryDelay(attempts.current)),
    );
    return () => clearTimeout(timer);
  }, [staleAt, tick]);
}
