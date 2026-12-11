import { useSyncExternalStore } from "react";

/**
 * Where portfolio prices come from:
 * - "onchain": Chainlink and Aave oracles through the user's RPC only. No price
 *   API is contacted. The default everywhere: a third party sees nothing unless
 *   the person opts in.
 * - "binance": Binance's public ticker plus SEAL's cached feed (faster). Opt-in:
 *   Binance and the feed see the person's IP address and when they look.
 */
export type PriceSource = "binance" | "onchain";
export const PRICE_SOURCE_KEY = "seal:price-source:v1";
/** Before the source choice, a Binance on/off switch. "off" meant "no third
 * party", which on-chain now honours. */
export const FAST_PRICES_KEY = "seal:binance-prices:v1";
const EVENT = "seal:price-preference";
let fallback: PriceSource | undefined;
let sessionOverride: PriceSource | undefined;

/** On-chain on every host, mirrors included: no price API unless chosen. */
export const defaultPriceSource = (): PriceSource => "onchain";

export function priceSource(): PriceSource {
  if (sessionOverride) return sessionOverride;
  try {
    const saved = localStorage.getItem(PRICE_SOURCE_KEY);
    if (saved === "binance" || saved === "onchain") return saved;
    if (localStorage.getItem(FAST_PRICES_KEY) === "off") return "onchain";
  } catch {
    return fallback ?? defaultPriceSource();
  }
  return defaultPriceSource();
}
export const fastPricesEnabled = () => priceSource() === "binance";

export function setPriceSource(source: PriceSource) {
  fallback = source;
  try {
    localStorage.setItem(PRICE_SOURCE_KEY, source);
    localStorage.removeItem(FAST_PRICES_KEY);
    sessionOverride = undefined;
  } catch {
    sessionOverride = source;
  }
  window.dispatchEvent(new Event(EVENT));
}
function subscribe(listener: () => void) {
  const storage = (event: StorageEvent) => {
    if (
      event.key === PRICE_SOURCE_KEY ||
      event.key === FAST_PRICES_KEY ||
      event.key === null
    ) {
      sessionOverride = undefined;
      listener();
    }
  };
  window.addEventListener(EVENT, listener);
  window.addEventListener("storage", storage);
  return () => {
    window.removeEventListener(EVENT, listener);
    window.removeEventListener("storage", storage);
  };
}
export const usePriceSource = () =>
  useSyncExternalStore(subscribe, priceSource, defaultPriceSource);
