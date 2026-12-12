import { LockKeyhole, TrendingUp } from "lucide-react";
import { t } from "../../../shared/i18n/core";
import { money } from "../math";

/** The same three slots while the account, its prices or its rates are loading. */
export function MobileBalanceSummary({
  rate,
  daily,
  hidden,
  demo,
  testnet,
}: {
  rate?: string;
  daily: number;
  hidden: boolean;
  demo: boolean;
  testnet: boolean;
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
            {testnet
              ? t("{rate} testnet APY", { rate })
              : t("{rate} APY", { rate })}
          </span>
          <span>
            {hidden
              ? t("•••• a day")
              : t("+{amount} a day", { amount: money(daily, 2) })}
          </span>
        </>
      )}
      <span>
        <LockKeyhole size={14} aria-hidden="true" />
        {demo ? t("Demo") : t("Shielded")}
      </span>
    </p>
  );
}
