import { useEffect, useState, type ReactNode } from "react";
import { Minus, Plus } from "lucide-react";
import { t } from "../../../shared/i18n/core";

/** Keep full review details available without letting them crowd out the next step. */
export function TransactionReview({
  active,
  summary,
  children,
}: {
  active: boolean;
  summary: string;
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(!active);
  useEffect(() => setExpanded(!active), [active]);
  return (
    <details
      className={`transaction-details ${active ? "transaction-in-progress" : ""}`}
      open={expanded}
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <summary>
        <span>{summary}</span>
        <span className="fine-print">
          {expanded ? (
            <Minus size={16} aria-hidden="true" />
          ) : (
            <Plus size={16} aria-hidden="true" />
          )}
          {expanded ? t("Hide details") : t("Show details")}
        </span>
      </summary>
      {children}
    </details>
  );
}
