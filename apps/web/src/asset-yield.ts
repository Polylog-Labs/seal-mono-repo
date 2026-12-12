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

export function formatAssetApy(apy: number | undefined, label = "APY") {
  return apy === undefined
    ? en("Rate unavailable")
    : `${(apy * 100).toFixed(2)}% ${label}`;
}
