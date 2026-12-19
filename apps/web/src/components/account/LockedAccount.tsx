import { useState } from "react";
import { KeyRound, LockKeyhole, RotateCcw } from "lucide-react";
import { illustrations } from "../../../../shared/illustrations";
import { usePhoneLayout } from "../../../../shared/use-phone-layout";
import { t } from "../../../../shared/i18n/core";
import { selectedAccount } from "../../account-access";
import { iPhoneApp } from "../../platform/shell";
import { headerAccount } from "../../saved-accounts";
import type { Config } from "../../types";
import type { AccountAccess } from "../../use-account-access";
import { FlowingBackground } from "../FlowingBackground";
import type { AccountPanel } from "./AccountDock";
import { AccountSwitcher } from "./AccountSwitcher";
import { UnlockAccount } from "./UnlockAccount";
import "./account-dock.css";
import "./locked-account.css";

/**
 * The Overview while a saved account is locked: one card that unlocks it in place. The SEAL
 * address stays hidden until then. The iPhone app keeps its own PIN screen, so there the card
 * has one button that opens it.
 */
export function LockedAccount({
  config,
  access,
  disabled,
  open,
  openPanel,
}: {
  config: Config;
  access: AccountAccess;
  disabled: boolean;
  /** Retries device storage, takes the account from another tab, or opens the account dock. */
  open: () => void;
  openPanel: (panel: AccountPanel) => void;
}) {
  const phone = usePhoneLayout();
  const [unlocking, setUnlocking] = useState(false);
  const saved = selectedAccount(config);
  const preferred =
    access.preferred ?? (saved?.kind === "private" ? saved.address : undefined);
  const account = headerAccount(access.accounts, undefined, preferred);
  const elsewhere = access.state === "in-use-elsewhere";
  const unreadable = access.state === "storage-error";
  return (
    <section className="locked-account" aria-labelledby="locked-account-title">
      <div className="locked-account-wave" aria-hidden="true">
        <FlowingBackground variant="illustration" />
      </div>
      <div className="locked-account-card">
        <img
          src={illustrations.privacy}
          className="locked-account-seal"
          alt=""
          width="120"
          height="120"
          fetchPriority="high"
        />
        <h2 id="locked-account-title">{t("Welcome back")}</h2>
        {account && (
          // Another account can't take over the form while it is opening this one.
          <div className="locked-account-who" inert={unlocking}>
            <AccountSwitcher
              config={config}
              access={access}
              openPanel={openPanel}
            />
          </div>
        )}
        {account && !elsewhere && !unreadable && !iPhoneApp() ? (
          <UnlockAccount
            key={account.id}
            card
            phone={phone}
            config={config}
            accounts={access.accounts}
            preferred={account.id}
            onBusy={setUnlocking}
            claim={access.claim}
            onUnlocked={access.opened}
            create={() => openPanel("create")}
            restore={() => openPanel("restore")}
          />
        ) : (
          <button
            type="button"
            className="button primary full-width"
            disabled={disabled}
            onClick={open}
          >
            {unreadable ? <RotateCcw size={17} /> : <KeyRound size={17} />}
            {elsewhere
              ? t("Open in this tab")
              : unreadable
                ? t("Try again")
                : account
                  ? t("Unlock account")
                  : t("Restore account")}
          </button>
        )}
        <p className="locked-account-note">
          <LockKeyhole size={13} aria-hidden="true" />
          {t("Your account is encrypted on this device.")}
        </p>
      </div>
    </section>
  );
}
