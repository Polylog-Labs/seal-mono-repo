import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fetchBinancePrices, useBinancePrices } from "./binance-prices";
import { appShell } from "./platform/shell";
import { priceSource, usePriceSource } from "./price-preferences";
import { onchainPriceMemory, useOnchainPrices } from "./onchain-prices";
import type { Config } from "./types";
import { isIdle, type AssetMode, type TokenSymbol } from "./assets";
import { apyFromApr, netApr, units } from "./math";
import {
  MARKET_ASSETS,
  PRICE_IDS,
  PRICE_FRESH_AGE,
  PRICE_SAVED_AGE,
  mergeMarketQuotes,
  parseMarketQuotes,
  type UsdPrices,
} from "./market-data";
export type { UsdPrices } from "./market-data";

const MAX_PRICE_AGE = PRICE_FRESH_AGE;
export function parseUsdPrices(input: unknown, now = Date.now()): UsdPrices {
  if (!input || typeof input !== "object") return {};
  const result: UsdPrices = {};
  for (const [symbol, id] of Object.entries(PRICE_IDS)) {
    const quote = (
      input as Record<string, { usd?: number; last_updated_at?: number }>
    )[id];
    if (
      quote &&
      typeof quote.usd === "number" &&
      Number.isFinite(quote.usd) &&
      quote.usd > 0 &&
      typeof quote.last_updated_at === "number"
    ) {
      const updatedAt = quote.last_updated_at * 1000;
      if (
        Number.isFinite(updatedAt) &&
        now - updatedAt < MAX_PRICE_AGE &&
        updatedAt <= now + 30_000
      )
        result[symbol as TokenSymbol] = { usd: quote.usd, updatedAt };
    }
  }
  return result;
}
// Public market cache only: no holdings, wallet addresses or account state.
const PRICE_CACHE_KEY = "seal:public-usd-prices:v1";
export function parseFallbackPrices(
  input: unknown,
  now = Date.now(),
): UsdPrices {
  const coins = (
    input as {
      coins?: Record<
        string,
        { price?: number; timestamp?: number; confidence?: number }
      >;
    }
  )?.coins;
  const normalized: Record<string, unknown> = {};
  for (const id of Object.values(PRICE_IDS)) {
    const coin = coins?.[`coingecko:${id}`];
    if (
      coin &&
      typeof coin.confidence === "number" &&
      Number.isFinite(coin.confidence) &&
      coin.confidence >= 0.9
    )
      normalized[id] = { usd: coin.price, last_updated_at: coin.timestamp };
  }
  return parseUsdPrices(normalized, now);
}
function savedPublicPrices(): UsdPrices {
  try {
    const saved = JSON.parse(localStorage.getItem(PRICE_CACHE_KEY) || "{}");
    return parseMarketQuotes(saved);
  } catch {
    return {};
  }
}
let pendingPrices: Promise<UsdPrices> | undefined;
let nextPriceRequest = 0;
let priceMemory: UsdPrices = {};
/** SEAL's cached feed, or in on-chain mode the last on-chain read for
 * `chainId` (no request at all: nothing leaves for a price API). The feed is
 * asked at most every few minutes, unless `force` (a held quote has aged). */
export async function fetchUsdPrices(
  chainId?: number,
  force = false,
): Promise<UsdPrices> {
  if (priceSource() === "onchain")
    return chainId === undefined ? {} : onchainPriceMemory(chainId);
  // There is no hosted /api/market in the installed app. Use the same
  // on-chain fallback for gas estimates as for the portfolio below.
  if (appShell) {
    const fallback = chainId === undefined ? {} : onchainPriceMemory(chainId);
    return { ...fallback, ...(await fetchBinancePrices(force)) };
  }
  if (pendingPrices) return pendingPrices;
  if (!force && Date.now() < nextPriceRequest) return priceMemory;
  pendingPrices = (async () => {
    let quotes: UsdPrices = {};
    try {
      const response = await fetch("/api/market?kind=prices", {
        signal: AbortSignal.timeout(10000),
        credentials: "omit",
        referrerPolicy: "no-referrer",
      });
      if (response.ok)
        quotes = parseMarketQuotes((await response.json())?.quotes);
    } catch {
      /* Preserve bounded saved estimates while the cached API recovers. */
    }
    priceMemory = parseMarketQuotes(
      mergeMarketQuotes(savedPublicPrices(), priceMemory, quotes),
    );
    nextPriceRequest =
      Date.now() + (Object.keys(quotes).length ? 180000 : 120000);
    if (Object.keys(quotes).length) {
      try {
        localStorage.setItem(PRICE_CACHE_KEY, JSON.stringify(priceMemory));
      } catch {
        /* Optional public cache. */
      }
    }
    return priceMemory;
  })().finally(() => {
    pendingPrices = undefined;
  });
  return pendingPrices;
}
/** Tokens SEAL's feed doesn't list (Binance lists fewer): no price in fast mode at all. */
const FEED_UNLISTED = (Object.keys(PRICE_IDS) as TokenSymbol[]).filter(
  (symbol) =>
    symbol !== "ETH" &&
    !MARKET_ASSETS.some((asset) => asset.symbol === symbol),
);
/** ETH is priced as WETH, one for one, by whichever source priced WETH. */
const withEth = (prices: UsdPrices): UsdPrices =>
  prices.WETH && !prices.ETH ? { ...prices, ETH: prices.WETH } : prices;
/** Portfolio prices from the chosen source. On-chain mode reads `config`'s
 * chain through its RPC and never contacts Binance or SEAL's price feed. */
export function useUsdPrices(enabled: boolean, config?: Config) {
  const onchain = usePriceSource() === "onchain";
  const feed = !onchain && !appShell;
  const fast = useBinancePrices(enabled && !onchain);
  const chain = useOnchainPrices(enabled && !feed, config);
  const fastPrices = fast.prices;
  const chainPrices = chain.prices;
  const [prices, setPrices] = useState<UsdPrices>(() =>
    parseMarketQuotes(mergeMarketQuotes(savedPublicPrices(), priceMemory)),
  );
  const [loading, setLoading] = useState(enabled);
  const feedRefresh = useRef<() => void>(() => {});
  useEffect(() => {
    if (!enabled || !feed) return;
    let closed = false;
    const refresh = async (force = false) => {
      setLoading(true);
      try {
        const next = await fetchUsdPrices(undefined, force);
        if (!closed)
          setPrices((previous) =>
            parseMarketQuotes(mergeMarketQuotes(previous, next)),
          );
      } finally {
        if (!closed) setLoading(false);
      }
    };
    feedRefresh.current = () => void refresh(true);
    void refresh();
    const timer = setInterval(() => void refresh(), 180000);
    return () => {
      closed = true;
      feedRefresh.current = () => {};
      clearInterval(timer);
    };
  }, [enabled, feed]);
  const combined = useMemo(
    () =>
      withEth(
        feed
          ? mergeMarketQuotes(prices, fastPrices)
          : { ...chainPrices, ...fastPrices },
      ),
    [feed, chainPrices, prices, fastPrices],
  );
  const refreshChain = chain.refresh,
    refreshFast = fast.refresh;
  /** Asks the chosen source again now, past its usual interval: a held quote has aged. */
  const refresh = useCallback(() => {
    if (feed) feedRefresh.current();
    else refreshChain();
    if (!onchain) refreshFast();
  }, [feed, onchain, refreshChain, refreshFast]);
  const unlisted = useMemo(
    () =>
      feed
        ? FEED_UNLISTED
        : onchain
          ? chain.unlisted
          : chain.unlisted.filter((symbol) => !fastPrices[symbol]),
    [feed, onchain, chain.unlisted, fastPrices],
  );
  return {
    prices: combined,
    loading: feed ? loading : enabled && !Object.keys(combined).length,
    /** Held tokens the chosen source has no price for at all: left out of totals, and named. */
    unlisted,
    refresh,
  };
}
type Position = {
  token: { symbol: TokenSymbol; decimals: number; mode?: AssetMode };
  balance: bigint;
  apr: number | null;
  feeBPS: number;
};
export function valuePortfolio(
  positions: Position[],
  prices: UsdPrices,
  now = Date.now(),
  allowSavedPrices = false,
) {
  let totalUsd = 0,
    annualYieldUsd = 0,
    apyYieldUsd = 0;
  const missing: TokenSymbol[] = [];
  const missingRates: TokenSymbol[] = [];
  const assets = positions
    .filter((position) => position.balance > 0n)
    .map((position) => {
      const { symbol, decimals } = position.token;
      const quote = prices[symbol];
      const valid =
        quote &&
        Number.isFinite(quote.usd) &&
        quote.usd > 0 &&
        Number.isFinite(quote.updatedAt) &&
        quote.updatedAt > 0 &&
        now - quote.updatedAt <
          (allowSavedPrices ? PRICE_SAVED_AGE : MAX_PRICE_AGE) &&
        quote.updatedAt <= now + 30_000;
      const valueUsd = valid
        ? units(position.balance, decimals) * quote.usd
        : undefined;
      const custody = isIdle(position.token);
      const rateAvailable = custody || position.apr !== null;
      if (!rateAvailable) missingRates.push(symbol);
      // Zero only stops balance animation. rateAvailable gates displayed APY and projections.
      const apr =
        custody || position.apr === null
          ? 0
          : netApr(position.apr, position.feeBPS);
      if (valueUsd === undefined) missing.push(symbol);
      else {
        totalUsd += valueUsd;
        annualYieldUsd += valueUsd * apr;
        apyYieldUsd += valueUsd * apyFromApr(apr);
      }
      return { symbol, valueUsd, apr, rateAvailable, custody };
    });
  return {
    totalUsd,
    assets,
    complete: missing.length === 0,
    missing,
    ratesComplete: missingRates.length === 0,
    missingRates,
    weightedApr: totalUsd > 0 ? annualYieldUsd / totalUsd : 0,
    weightedApy: totalUsd > 0 ? apyYieldUsd / totalUsd : 0,
    dailyYieldUsd: annualYieldUsd / 365,
  };
}
