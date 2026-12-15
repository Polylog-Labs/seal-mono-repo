import { en } from "../../shared/i18n/core";
import { issuerFreezeNote } from "./issuer-freeze";
import type { Config, PoolPosition } from "./types";

/** Shared by wallet confirmations and deposit addresses, which have no confirmation step. */
export function depositRiskNotices(
  config: Config,
  position: Pick<PoolPosition, "symbol">,
): readonly string[] {
  if (config.preview || config.local || config.fork) return [];
  if (config.chainId !== 1 && config.chainId !== 8453) return [];
  const notice = en(
    "SEAL is provided as is, without warranty. You could lose all your funds. SEAL will not reimburse losses.",
  );
  const issuer = issuerFreezeNote(position.symbol);
  return issuer ? [notice, issuer] : [notice];
}
