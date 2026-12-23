import type { ReactNode } from "react";
import { LockKeyhole, Plus, WifiOff } from "lucide-react";
import { say, t } from "../../../shared/i18n/core";
import { NetworkMenu } from "../NetworkMenu";
import { selectedAccount } from "../account-access";
import { useUnlockTarget } from "../saved-accounts";
import type { Config } from "../types";
import { AccountAvatar } from "./account/AccountAvatar";
import { LanguageMenu } from "./LanguageMenu";
import type { DepositAction, ShellNavigation } from "./use-shell-navigation";

export function ToolbarActions({
  nav,
  config,
  online,
  sandbox,
  environment,
  onDeposit,
  depositAction,
  walletButton,
  notifications,
}: {
  nav: ShellNavigation;
  config: Config;
  online: boolean;
  sandbox: boolean;
  environment: boolean;
  onDeposit?: () => void;
  depositAction: DepositAction;
  walletButton: ReactNode;
  notifications?: ReactNode;
}) {
  const { settings, destination, navigate, onNavigateIntent, fit, sidebar } =
    nav;
  // "Unlock" shows the picture of the account it opens: the one this network opened last.
  const lastOpened = selectedAccount(config);
  const unlockTarget = useUnlockTarget(
    lastOpened?.kind === "private" ? lastOpened.address : undefined,
  );
  const unlocks = depositAction === "unlock" ? unlockTarget : undefined;
  const depositLabel =
    depositAction === "unlock"
      ? t("Unlock")
      : depositAction === "create"
        ? t("Create account")
        : t("Shield funds");

  return (
    <div className="topbar-actions">
      {!online && (
        <span
          className="offline-pill"
          title={t(
            "You’re offline. Previously loaded information may be out of date.",
          )}
        >
          <WifiOff size={15} aria-hidden="true" />
          <span className="visually-hidden">{t("You’re offline")}</span>
        </span>
      )}
      {environment && fit.value.pill && (
        <span className="environment-mode-pill" data-fold="pill">
          {sandbox ? t("Sandbox") : t("Testnet")}
        </span>
      )}
      {(fit.value.tools < 2 || (fit.mobile && settings)) && (
        <span className="topnav-fold" data-fold="network">
          <NetworkMenu config={config} onBack={() => navigate("overview")} />
        </span>
      )}
      {fit.value.tools < 1 && (
        <span className="topnav-fold" data-fold="tools">
          {settings && !sidebar && (
            <button
              className={`icon-button topnav-icon ${destination === "settings" ? "active" : ""}`}
              aria-label={say(settings.label)}
              aria-current={destination === "settings" ? "page" : undefined}
              onClick={() => navigate("settings")}
              onPointerEnter={() => onNavigateIntent?.("settings")}
            >
              <settings.icon size={19} aria-hidden="true" />
            </button>
          )}
          {fit.value.language && <LanguageMenu />}
          {notifications}
        </span>
      )}
      {onDeposit && (!fit.mobile || depositAction !== "deposit") && (
        <button
          type="button"
          className="topnav-deposit"
          aria-label={depositLabel}
          aria-description={
            unlocks && t("Unlock {account}", { account: unlocks.label })
          }
          title={unlocks && t("Unlock {account}", { account: unlocks.label })}
          onClick={(event) => {
            event.currentTarget.focus({ preventScroll: true });
            onDeposit();
          }}
        >
          {unlocks ? (
            <AccountAvatar account={unlocks} size={22} lock />
          ) : depositAction === "unlock" ? (
            <LockKeyhole size={16} aria-hidden="true" />
          ) : (
            <Plus size={16} aria-hidden="true" />
          )}
          <span>{depositLabel}</span>
        </button>
      )}
      {walletButton}
    </div>
  );
}
