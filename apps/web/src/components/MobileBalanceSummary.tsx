import { TrendingUp } from "lucide-react";
import { t } from "../../../shared/i18n/core";
import { money } from "../math";

/** Keep the estimated rate and daily earnings together beneath the balance. */
export function MobileBalanceSummary({
  rate,
  daily,
  hidden,
  demo,
  testnet,
  privateOnly,
}: {
  rate?: string;
  daily: number;
  hidden: boolean;
  demo: boolean;
  testnet: boolean;
  privateOnly?: boolean;
}) {
  return (
    <p className="balance-summary">
      {rate === undefined ? (
        <>
          <span className="is-loading" aria-hidden="true" />
          <span className="is-loading" aria-hidden="true" />
        </>
      ) : (
        <>
          <span>
            <TrendingUp size={15} aria-hidden="true" />
            {privateOnly
              ? t("{rate} private balance APY", { rate })
              : testnet
                ? t("{rate} testnet APY", { rate })
                : t("{rate} APY", { rate })}
          </span>
          {(hidden || daily > 0) && (
            <span>
              {hidden
                ? t("•••• a day")
                : t("+{amount} a day", {
                    amount: daily < 0.01 ? "<$0.01" : money(daily, 2),
                  })}
            </span>
          )}
        </>
      )}
      {demo && <span>{t("Demo")}</span>}
    </p>
  );
}
