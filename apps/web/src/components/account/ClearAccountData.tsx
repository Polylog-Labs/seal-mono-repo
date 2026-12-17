import { appShell } from "../../platform/shell";
import { useState } from "react";
import { Trash2 } from "lucide-react";
import { clearAccountData } from "../../account-clear";
import type { SavedAccount } from "../../account-profile";
import { RemovalConfirm } from "./RemovalConfirm";
import { t } from "../../../../shared/i18n/core";
import { Rich } from "../../../../shared/i18n/Rich";
import "./clear-account.css";

/**
 * Settings: verify access to every account and confirm the backups in place.
 */
export function ClearAccountData({
  accounts,
  saveBackup,
  lock,
}: {
  accounts: readonly SavedAccount[];
  /** Present while an account is open, so its account file can be saved first. */
  saveBackup?: () => Promise<void>;
  lock: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  return (
    <section
      className="panel settings-panel clear-account"
      aria-labelledby="clear-account-title"
    >
      <div className="panel-heading">
        <h2 id="clear-account-title">{t("Clear account state and data")}</h2>
      </div>
      <div className="setting-row">
        <div>
          <strong>
            {appShell
              ? t("Remove accounts from this device")
              : t("Remove accounts from this browser")}
          </strong>
          <p>
            {appShell
              ? t(
                  "Removes local accounts, protected unlock keys and in-app copies. Funds, exported files and encrypted backups on relayers stay where they are.",
                )
              : t(
                  "Deletes every SEAL account saved here. Your funds stay in the pool, and each account’s 24 recovery words or recovery file bring it back on any device.",
                )}
          </p>
        </div>
        {(!open || !accounts.length) && (
          <button
            type="button"
            className="button secondary clear-account-start"
            disabled={!accounts.length}
            onClick={() => setOpen(true)}
          >
            <Trash2 size={15} aria-hidden="true" /> {t("Clear account data")}
          </button>
        )}
      </div>
      {open && !!accounts.length && (
        <RemovalConfirm
          key={accounts.map(({ id }) => id).join(":")}
          accounts={accounts}
          label={t("Confirm clearing")}
          warning={
            <Rich
              text="<strong>Your funds stay in the pool.</strong> Without each account’s recovery words or recovery file, clearing this data loses its funds for good. This cannot be undone."
              tags={{ strong: (text) => <strong>{text}</strong> }}
            />
          }
          check={t(
            "I have the recovery words or recovery file of every account here.",
          )}
          saveBackup={saveBackup}
          confirm={t("Clear account data")}
          working={t("Clearing…")}
          onConfirm={async (verification) => {
            await verification.requireCurrent("all");
            await lock();
            await clearAccountData(verification);
            location.reload();
          }}
          onCancel={() => setOpen(false)}
        />
      )}
    </section>
  );
}
