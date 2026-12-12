import type { PublicRate } from "../public-rates";
import type { DemoTokenSymbol } from "./demo";
import { RATE_SAVED_AGE } from "./rate-cache";

export const SANDBOX_FALLBACK_APY = 0.0314;
// Displays compound APY, while the balance model accrues continuously from APR.
export const SANDBOX_FALLBACK_APR = Math.log1p(SANDBOX_FALLBACK_APY);

export function sandboxRate(
  rates: PublicRate[],
  symbol: DemoTokenSymbol,
  now: number,
) {
  return rates.find(
    (rate) => rate.symbol === symbol && now - rate.fetchedAt < RATE_SAVED_AGE,
  );
}

/** A missing reference rate must never make locally saved demo funds unavailable. */
export function sandboxPortfolioYield(
  holdings: { symbol: DemoTokenSymbol; value: number }[],
  rates: PublicRate[],
  now: number,
) {
  const active = holdings.filter(({ value }) => value > 0);
  const fallback = active.some(
    ({ symbol }) => !sandboxRate(rates, symbol, now),
  );
  const total = active.reduce((sum, { value }) => sum + value, 0);
  return {
    fallback,
    apr: fallback
      ? SANDBOX_FALLBACK_APR
      : total > 0
        ? active.reduce(
            (sum, { symbol, value }) =>
              sum + value * sandboxRate(rates, symbol, now)!.apr,
            0,
          ) / total
        : 0,
  };
}
