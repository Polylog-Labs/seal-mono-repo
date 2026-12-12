import { PRICE_FRESH_AGE, type UsdPrices } from "../web/src/market-data";

// A fixed public query, independent of wallets, balances and selected assets.
const MARKETS = {
  ETHUSDT: "WETH",
  WBTCUSDT: "WBTC",
  USDCUSDT: "USDC",
  XAUTUSDT: "XAUT",
} as const;
export const BINANCE_PRICE_URL = `https://data-api.binance.vision/api/v3/ticker/24hr?type=MINI&symbols=${encodeURIComponent(JSON.stringify(Object.keys(MARKETS)))}`;
export function parseBinancePrices(
  value: unknown,
  now = Date.now(),
): UsdPrices {
  if (!Array.isArray(value)) return {};
  const result: UsdPrices = {};
  for (const quote of value) {
    if (
      !quote ||
      typeof quote !== "object" ||
      !Object.hasOwn(MARKETS, quote.symbol)
    )
      continue;
    const price = Number(quote.lastPrice);
    const updatedAt = quote.closeTime;
    if (
      !Number.isFinite(price) ||
      price <= 0 ||
      typeof updatedAt !== "number" ||
      !Number.isFinite(updatedAt) ||
      updatedAt <= 0 ||
      now - updatedAt >= PRICE_FRESH_AGE ||
      updatedAt > now + 30_000 ||
      !(Number(quote.count) > 0)
    )
      continue;
    const symbol = MARKETS[quote.symbol as keyof typeof MARKETS];
    result[symbol] = { usd: price, updatedAt, source: "binance" };
  }
  const timestamps = Object.values(result).map((quote) => quote.updatedAt);
  // Portfolio estimates intentionally use USDT as the USD reference.
  if (timestamps.length)
    result.USDT = {
      usd: 1,
      updatedAt: Math.max(...timestamps),
      source: "binance",
    };
  return result;
}
