import type { Config } from "../types";
import type { PublicRate } from "../public-rates";
export const RATE_FRESH_AGE = 2 * 60_000;
export const RATE_SAVED_AGE = 60 * 60_000;
const key = (config: Config) =>
  `seal:preview-rates:v1:${config.chainId}:${config.aavePool.toLowerCase()}`;
export function parsePublicRates(
  input: unknown,
  config: Config,
  now = Date.now(),
): PublicRate[] {
  if (!Array.isArray(input)) return [];
  const rates = new Map<string, PublicRate>();
  for (const rate of input) {
    if (
      !rate ||
      !config.tokens.some((token) => token.symbol === rate.symbol) ||
      typeof rate.apr !== "number" ||
      !Number.isFinite(rate.apr) ||
      rate.apr < 0 ||
      typeof rate.fetchedAt !== "number" ||
      !Number.isFinite(rate.fetchedAt) ||
      rate.fetchedAt <= 0 ||
      rate.fetchedAt > now + 30_000 ||
      now - rate.fetchedAt >= RATE_SAVED_AGE
    )
      continue;
    if (
      !rates.has(rate.symbol) ||
      rates.get(rate.symbol)!.fetchedAt < rate.fetchedAt
    )
      rates.set(rate.symbol, {
        symbol: rate.symbol,
        apr: rate.apr,
        ...(typeof rate.borrowApr === "number" &&
        Number.isFinite(rate.borrowApr) &&
        rate.borrowApr >= 0
          ? { borrowApr: rate.borrowApr }
          : {}),
        ...(typeof rate.liquidationThreshold === "number" &&
        rate.liquidationThreshold > 0 &&
        rate.liquidationThreshold <= 1 &&
        typeof rate.liquidationPenalty === "number" &&
        rate.liquidationPenalty >= 0 &&
        rate.liquidationPenalty < 1
          ? {
              liquidationThreshold: rate.liquidationThreshold,
              liquidationPenalty: rate.liquidationPenalty,
            }
          : {}),
        ...(typeof rate.ltv === "number" && rate.ltv >= 0 && rate.ltv < 1
          ? { ltv: rate.ltv }
          : {}),
        ...(typeof rate.canSupply === "boolean"
          ? { canSupply: rate.canSupply }
          : {}),
        ...(typeof rate.canBorrow === "boolean"
          ? { canBorrow: rate.canBorrow }
          : {}),
        fetchedAt: rate.fetchedAt,
      });
  }
  return [...rates.values()];
}
export function savedPublicRates(config: Config) {
  try {
    return parsePublicRates(
      JSON.parse(localStorage.getItem(key(config)) || "[]"),
      config,
    );
  } catch {
    return [];
  }
}
export function savePublicRates(config: Config, rates: PublicRate[]) {
  try {
    localStorage.setItem(key(config), JSON.stringify(rates));
  } catch {
    /* Optional public cache. */
  }
}
