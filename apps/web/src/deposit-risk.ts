import { en } from "../../shared/i18n/core";
import type { Config } from "./types";

/** Shared by wallet confirmations and deposit addresses, which have no confirmation step. */
export function depositRiskNotice(config: Config) {
  if (config.preview || config.local || config.fork) return;
  if (config.chainId !== 1 && config.chainId !== 8453) return;
  return en(
    "SEAL is provided as is, without warranty. You could lose all your funds. SEAL will not reimburse losses.",
  );
}
