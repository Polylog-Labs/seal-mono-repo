import { en } from "../../shared/i18n/core";

/** Idle funds earn 0%, so only the Aave balance contributes to the asset APY. */
export function blendedAssetApy(
  total: bigint,
  earning: bigint,
  aaveApy?: number,
): number | undefined {
  if (total === 0n || earning === 0n) return 0;
  return aaveApy === undefined
    ? undefined
    : (Number(earning) / Number(total)) * aaveApy;
}

/** In token units, using the same net APR / 365 as Overview. The quoted APY
 * includes compounding, so recover the annual rate before taking a day. */
export function dailyAssetEarnings(
  earning: bigint,
  decimals: number,
  apy?: number,
) {
  if (earning === 0n) return 0;
  if (apy === undefined || !Number.isFinite(apy) || apy < 0) return undefined;
  return ((Number(earning) / 10 ** decimals) * Math.log1p(apy)) / 365;
}

export function formatAssetApy(apy: number | undefined, label = "APY") {
  return apy === undefined
    ? en("Rate unavailable")
    : `${(apy * 100).toFixed(2)}% ${label}`;
}
