import {
  ArrowDownToLine,
  ArrowDownUp,
  ArrowUpFromLine,
  Plus,
  Send,
} from "lucide-react";
import { useEffect, useState } from "react";
import type { Page } from "./navigation";
import type { TokenSymbol } from "../types";
import { t } from "../../../shared/i18n/core";
import "./quick-actions.css";

export type QuickAction = "deposit" | "swap" | "send" | "receive" | "withdraw";

/** The phone's shortcut row below the balance. */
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
              <Icon size={22} strokeWidth={2} />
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
  const [shortcut, setShortcut] = useState<{
    page: Page;
    action: QuickAction;
    asset?: TokenSymbol;
  }>();
  useEffect(() => {
    if (shortcut && page !== shortcut.page) setShortcut(undefined);
  }, [page, shortcut]);
  return {
    go(action: QuickAction, asset?: TokenSymbol) {
      const destination =
        action === "swap"
          ? "swap"
          : action === "send" || action === "receive"
            ? "notes"
            : "shield";
      setShortcut({ page: destination, action, asset });
      navigate(destination);
    },
    transfersTab:
      shortcut?.action === "receive" ? ("receive" as const) : ("send" as const),
    transferAsset: shortcut?.action === "send" ? shortcut.asset : undefined,
    shieldAction:
      shortcut?.action === "withdraw"
        ? ("withdraw" as const)
        : ("deposit" as const),
  };
}
