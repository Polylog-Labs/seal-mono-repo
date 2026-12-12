import {
  ArrowDownToLine,
  ArrowDownUp,
  ArrowUpFromLine,
  Plus,
  Send,
} from "lucide-react";
import { useEffect, useState } from "react";
import type { Page } from "./navigation";
import { t } from "../../../shared/i18n/core";
import "./quick-actions.css";

export type QuickAction = "deposit" | "swap" | "send" | "receive" | "withdraw";

/**
 * The phone's row of account actions under the balance: one tap to each, as a wallet app has
 * them. Wide screens reach the same actions from the top bar and the asset rows, so the row
 * shows on phones only (quick-actions.css).
 */
export function QuickActions({
  onAction,
  disabled = false,
}: {
  onAction: (action: QuickAction) => void;
  disabled?: boolean;
}) {
  const actions = [
    { action: "deposit", label: t("Deposit"), icon: Plus },
    { action: "swap", label: t("Swap"), icon: ArrowDownUp },
    { action: "send", label: t("Send"), icon: Send },
    { action: "receive", label: t("Receive"), icon: ArrowDownToLine },
    { action: "withdraw", label: t("Withdraw"), icon: ArrowUpFromLine },
  ] as const;
  return (
    <nav className="quick-actions" aria-label={t("Account actions")}>
      {/* One row of equal tiles, each as wide as the longest label in this language: they fill
          the screen when they fit, and the row scrolls sideways when they don't. */}
      <div className="quick-actions-row">
        {actions.map(({ action, label, icon: Icon }) => (
          <button
            key={action}
            type="button"
            className="quick-action"
            disabled={disabled}
            onClick={() => onAction(action)}
          >
            <span className="quick-action-icon" aria-hidden="true">
              <Icon size={20} strokeWidth={2.25} />
            </span>
            <span>{label}</span>
          </button>
        ))}
      </div>
    </nav>
  );
}

/**
 * Where a tile goes: Deposit and Withdraw open the Shield page, Send and Receive the Transfers
 * page, each on its own tab, and Swap its page; no tile opens a panel over the page. The tab
 * holds while its page is open: the next visit, from the tab bar, starts on the page's first tab.
 */
export function useQuickActionPages(
  page: Page,
  navigate: (page: Page) => void,
) {
  const [tab, setTab] = useState<QuickAction>();
  useEffect(() => {
    if (page !== "notes" && page !== "shield") setTab(undefined);
  }, [page]);
  return {
    go(action: QuickAction) {
      setTab(action);
      navigate(
        action === "swap"
          ? "swap"
          : action === "send" || action === "receive"
            ? "notes"
            : "shield",
      );
    },
    transfersTab: tab === "receive" ? ("receive" as const) : ("send" as const),
    shieldAction:
      tab === "withdraw" ? ("withdraw" as const) : ("deposit" as const),
  };
}
