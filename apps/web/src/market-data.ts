import type { TokenSymbol } from "./assets.js";
import manifest from "../../../seal-pool/packages/contracts/deployments/ethereum-assets.json" with { type: "json" };

export const PRICE_IDS: Record<TokenSymbol, string> = {
  USDC: "usd-coin",
  USDT: "tether",
  ETH: "ethereum",
  WETH: "weth",
  DAI: "dai",
  EURC: "euro-coin",
  PYUSD: "paypal-usd",
  wstETH: "wrapped-steth",
  XAUT: "tether-gold",
  WBTC: "wrapped-bitcoin",
};
export const MARKET_ASSETS = manifest.tokens.map((token) => ({
  ...token,
  symbol: token.symbol as TokenSymbol,
  priceId: PRICE_IDS[token.symbol as TokenSymbol],
  llamaId: `ethereum:${token.address.toLowerCase()}`,
}));
export const PRICE_FRESH_AGE = 5 * 60_000;
export const PRICE_SAVED_AGE = 60 * 60_000;
export type UsdPrices = Partial<
  Record<
    TokenSymbol,
    {
      usd: number;
      updatedAt: number;
      source?: "defillama" | "coingecko" | "binance" | "onchain";
    }
  >
>;
export function parseMarketQuotes(
  value: unknown,
  now = Date.now(),
  maxAge = PRICE_SAVED_AGE,
): UsdPrices {
  if (!value || typeof value !== "object") return {};
  const result: UsdPrices = {};
  for (const symbol of Object.keys(PRICE_IDS) as TokenSymbol[]) {
    const quote = (value as UsdPrices)[symbol];
    if (
      quote &&
      typeof quote.usd === "number" &&
      Number.isFinite(quote.usd) &&
      quote.usd > 0 &&
      typeof quote.updatedAt === "number" &&
      Number.isFinite(quote.updatedAt) &&
      quote.updatedAt > 0 &&
      quote.updatedAt <= now + 30_000 &&
      now - quote.updatedAt < maxAge
    ) {
      result[symbol] = {
        usd: quote.usd,
        updatedAt: quote.updatedAt,
        ...(quote.source === "defillama" ||
        quote.source === "coingecko" ||
        quote.source === "binance" ||
        quote.source === "onchain"
          ? { source: quote.source }
          : {}),
      };
    }
  }
  return result;
}
/**
 * `read` one at a time. A refresh asked for while one runs gets one more read once it ends:
 * that running read may have asked before what the refresh wants to see had changed.
 */
export function oneReadAtATime(read: () => Promise<unknown>) {
  let running = false;
  let again = false;
  const refresh = () => {
    if (running) {
      again = true;
      return;
    }
    running = true;
    void read()
      .catch(() => {})
      .finally(() => {
        running = false;
        if (again) {
          again = false;
          refresh();
        }
      });
  };
  return refresh;
}
export function mergeMarketQuotes(...sources: UsdPrices[]): UsdPrices {
  const result: UsdPrices = {};
  for (const source of sources)
    for (const symbol of Object.keys(source) as TokenSymbol[]) {
      const quote = source[symbol];
      if (
        quote &&
        (!result[symbol] || quote.updatedAt > result[symbol]!.updatedAt)
      )
        result[symbol] = quote;
    }
  return result;
}
