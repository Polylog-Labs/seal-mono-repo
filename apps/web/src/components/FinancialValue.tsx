import type { ReactNode } from "react";
import { t } from "../../../shared/i18n/core";

/** Unknown values never fall back to zero. Use for balances, rates and estimates. */
export function FinancialValue({
  loading = false,
  available = true,
  hidden = false,
  children,
}: {
  loading?: boolean;
  available?: boolean;
  hidden?: boolean;
  children?: ReactNode;
}) {
  if (hidden) return <>••••</>;
  if (loading)
    return (
      <span className="balance-skeleton financial-value-skeleton" role="status">
        <span className="visually-hidden">{t("Loading value")}</span>
      </span>
    );
  return <>{available ? children : "—"}</>;
}
