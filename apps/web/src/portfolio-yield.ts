import { apyFromApr } from "./math";

const YEAR_MS = 365 * 24 * 60 * 60 * 1000;
const accrued = (usd: number, apr: number, fetchedAt: number, now: number) =>
  usd * Math.exp((apr * Math.max(0, now - fetchedAt)) / YEAR_MS);

/** One current USD estimate of deposits, each accruing at its own rate since it was read. */
export function portfolioYield(
  deposits: {
    assets: { valueUsd?: number; apr: number; rateAvailable: boolean }[];
    fetchedAt: number;
  },
  now: number,
) {
  let totalUsd = 0;
  let annualAprUsd = 0;
  let annualApyUsd = 0;
  let ratesComplete = true;
  const add = (usd: number, apr: number, time: number) => {
    const current = accrued(usd, apr, time, now);
    totalUsd += current;
    annualAprUsd += current * apr;
    annualApyUsd += current * apyFromApr(apr);
  };
  for (const asset of deposits.assets) {
    if (
      asset.valueUsd === undefined ||
      !Number.isFinite(asset.valueUsd) ||
      asset.valueUsd < 0 ||
      !Number.isFinite(asset.apr)
    )
      return undefined;
    if (!asset.rateAvailable) ratesComplete = false;
    add(asset.valueUsd, asset.apr, deposits.fetchedAt);
  }
  if (!Number.isFinite(totalUsd) || totalUsd < 0) return undefined;
  return {
    totalUsd,
    apr: ratesComplete
      ? totalUsd > 0
        ? annualAprUsd / totalUsd
        : 0
      : undefined,
    apy: ratesComplete
      ? totalUsd > 0
        ? annualApyUsd / totalUsd
        : 0
      : undefined,
    dailyUsd: ratesComplete ? annualAprUsd / 365 : undefined,
  };
}
