import { useEffect, useState } from "react";
import type { TokenSymbol } from "../web/src/assets";

import {
  BINANCE_PRICE_URL,
  parseBinancePrices,
} from "../shared/binance-market";

const TTL = 30_000;
export type LandingPrices = {
  at: number;
  values: Partial<Record<TokenSymbol, number>>;
};
let saved: LandingPrices | undefined;

/** Reference estimates use active Binance markets, with 1 USDT = 1 USD. */
export function parseLandingPrices(data: unknown, at: number): LandingPrices {
  const quotes = parseBinancePrices(data, at);
  if (!Object.keys(quotes).length) throw new Error("Prices unavailable");
  return {
    // Preserve the oldest exchange timestamp rather than making old data fresh.
    at: Math.min(...Object.values(quotes).map((quote) => quote.updatedAt)),
    values: Object.fromEntries(
      Object.entries(quotes).map(([symbol, quote]) => [symbol, quote.usd]),
    ),
  };
}

export function estimatedOutput(
  prices: LandingPrices | undefined,
  source: TokenSymbol,
  destination: TokenSymbol,
  amount: string,
  now = Date.now(),
) {
  if (!prices || now - prices.at > TTL * 2) return;
  const from = prices.values[source],
    to = prices.values[destination];
  const input = Number(amount);
  if (!from || !to || !(input > 0) || !Number.isFinite(input)) return;
  return (input * from) / to;
}

export function useLandingPrices(enabled: boolean) {
  const [prices, setPrices] = useState(saved);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let request: AbortController | undefined;
    const update = async () => {
      if (!active || document.hidden || request) return;
      if (saved && Date.now() - saved.at < TTL) {
        setPrices(saved);
        return;
      }
      const controller = new AbortController();
      request = controller;
      const timeout = setTimeout(() => controller.abort(), 8000);
      setLoading(true);
      try {
        const response = await fetch(BINANCE_PRICE_URL, {
          signal: controller.signal,
          credentials: "omit",
          referrerPolicy: "no-referrer",
        });
        if (!response.ok) throw new Error("Prices unavailable");
        const next = parseLandingPrices(await response.json(), Date.now());
        if (active) {
          saved = next;
          setPrices(next);
          setFailed(false);
        }
      } catch {
        if (active) {
          setFailed(true);
          setPrices(undefined);
        }
      } finally {
        clearTimeout(timeout);
        request = undefined;
        if (active) setLoading(false);
      }
    };
    void update();
    const timer = setInterval(() => void update(), TTL);
    const visibility = () => {
      if (document.hidden) request?.abort();
      else void update();
    };
    document.addEventListener("visibilitychange", visibility);
    return () => {
      active = false;
      request?.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [enabled]);
  return { prices, loading, failed };
}
