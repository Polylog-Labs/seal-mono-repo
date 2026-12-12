import { useCallback, useEffect, useRef, useState } from "react";
import {
  PRICE_FRESH_AGE,
  parseMarketQuotes,
  type UsdPrices,
} from "./market-data";
import { fastPricesEnabled } from "./price-preferences";

import {
  BINANCE_PRICE_URL,
  parseBinancePrices,
} from "../../shared/binance-market";
export {
  BINANCE_PRICE_URL,
  parseBinancePrices,
} from "../../shared/binance-market";

let memory: UsdPrices = {};
const EMPTY: UsdPrices = {};
let nextRequest = 0;
let pending: Promise<UsdPrices> | undefined;
let controller: AbortController | undefined;
let consumers = 0;
/** Binance's ticker, at most once a minute unless `force` (a held quote has aged). */
export function fetchBinancePrices(force = false): Promise<UsdPrices> {
  if (!fastPricesEnabled()) return Promise.resolve({});
  if (pending) return pending;
  if (!force && Date.now() < nextRequest)
    return Promise.resolve(
      parseMarketQuotes(memory, Date.now(), PRICE_FRESH_AGE),
    );
  const request = new AbortController();
  controller = request;
  const timeout = setTimeout(() => request.abort(), 5000);
  const task = (async () => {
    try {
      const response = await fetch(BINANCE_PRICE_URL, {
        signal: request.signal,
        credentials: "omit",
        referrerPolicy: "no-referrer",
      });
      if (response.ok && !request.signal.aborted && fastPricesEnabled()) {
        const quotes = parseBinancePrices(await response.json());
        if (!request.signal.aborted && fastPricesEnabled()) memory = quotes;
      }
    } catch {
      /* The existing SEAL price feed stays available. */
    } finally {
      clearTimeout(timeout);
    }
    if (!request.signal.aborted) nextRequest = Date.now() + 60_000;
    return parseMarketQuotes(memory, Date.now(), PRICE_FRESH_AGE);
  })();
  pending = task;
  void task.finally(() => {
    if (pending === task) {
      pending = undefined;
      controller = undefined;
    }
  });
  return task;
}
export function useBinancePrices(enabled: boolean) {
  const [prices, setPrices] = useState<UsdPrices>(() =>
    enabled ? parseMarketQuotes(memory, Date.now(), PRICE_FRESH_AGE) : {},
  );
  const refresher = useRef<() => void>(() => {});
  useEffect(() => {
    if (!enabled) return;
    consumers++;
    let closed = false;
    const refresh = async (force = false) => {
      if (document.hidden) return;
      const quotes = await fetchBinancePrices(force);
      if (!closed) setPrices(quotes);
    };
    refresher.current = () => void refresh(true);
    void refresh();
    const timer = setInterval(() => void refresh(), 60_000);
    const shown = () => void refresh();
    document.addEventListener("visibilitychange", shown);
    return () => {
      closed = true;
      refresher.current = () => {};
      clearInterval(timer);
      document.removeEventListener("visibilitychange", shown);
      if (--consumers === 0) {
        // Coalesce React's immediate effect remount without sending twice.
        queueMicrotask(() => {
          if (consumers === 0) {
            controller?.abort();
            controller = undefined;
            pending = undefined;
          }
        });
      }
    };
  }, [enabled]);
  /** Asks Binance again now, past the once-a-minute limit: a held quote has aged. */
  const refresh = useCallback(() => refresher.current(), []);
  return { prices: enabled ? prices : EMPTY, refresh };
}
