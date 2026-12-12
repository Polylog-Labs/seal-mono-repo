import { Leaf } from "lucide-react";
import { apyFromApr, feeRecoveryDays } from "../math";
import { plural, t } from "../../../shared/i18n/core";

export function YieldFeeRecovery({
  principalUsd,
  costUsd,
  apr,
  custody = false,
  loading = false,
  testnet = false,
}: {
  principalUsd?: number;
  costUsd?: number;
  apr?: number;
  custody?: boolean;
  loading?: boolean;
  testnet?: boolean;
}) {
  const days =
    !custody &&
    principalUsd !== undefined &&
    costUsd !== undefined &&
    apr !== undefined
      ? feeRecoveryDays(principalUsd, costUsd, apr)
      : undefined;
  return (
    <div
      className={`relay-recovery${days === undefined ? " relay-recovery-neutral" : ""}`}
      data-testid="swap-fee-recovery"
    >
      <Leaf size={19} aria-hidden="true" />
      <div>
        <strong>
          {days !== undefined
            ? plural(
                Math.ceil(days),
                "Yield could cover gas and fees in ~# day",
                "Yield could cover gas and fees in ~# days",
              )
            : custody
              ? t("No lending-yield recovery estimate")
              : loading
                ? t("Estimating time to cover fees…")
                : t("Yield recovery estimate unavailable")}
        </strong>
        <p>
          {days !== undefined
            ? testnet
              ? t(
                  "{apy}% testnet APY, not indicative of mainnet returns, on the received assets. Assumes unchanged prices and rates; excludes price impact.",
                  { apy: (apyFromApr(apr!) * 100).toFixed(2) },
                )
              : t(
                  "{apy}% net APY on the received assets. Assumes unchanged prices and rates; excludes price impact.",
                  { apy: (apyFromApr(apr!) * 100).toFixed(2) },
                )
            : custody
              ? t("Custody assets do not earn SEAL lending yield.")
              : loading
                ? t("Calculated from the received assets and lending rate.")
                : t("Needs current prices and a positive lending rate.")}
        </p>
      </div>
    </div>
  );
}
