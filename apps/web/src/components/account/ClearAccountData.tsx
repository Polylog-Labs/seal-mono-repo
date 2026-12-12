import { useState } from "react";
import { Trash2 } from "lucide-react";
import { clearAccountData } from "../../account-clear";
import { RemovalConfirm } from "./RemovalConfirm";
import { t } from "../../../../shared/i18n/core";
import { Rich } from "../../../../shared/i18n/Rich";
import "./clear-account.css";

/**
 * Settings: remove every account from this browser. It asks for the recovery
 * words first, in place (no dialog), because clearing without them loses the funds.
 */
export function ClearAccountData({
  hasAccounts,
  saveBackup,
  lock,
}: {
  hasAccounts: boolean;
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
          <strong>{t("Remove accounts from this browser")}</strong>
          <p>
            {t(
              "Deletes every SEAL account saved here. Your funds stay in the pool, and each account’s 24 recovery words or recovery file bring it back on any device.",
            )}
          </p>
        </div>
        {!open && (
          <button
            type="button"
            className="button secondary clear-account-start"
            disabled={!hasAccounts}
            onClick={() => setOpen(true)}
          >
            <Trash2 size={15} aria-hidden="true" /> {t("Clear account data")}
          </button>
        )}
      </div>
      {open && (
        <RemovalConfirm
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
          onConfirm={() =>
            lock()
              .catch(() => undefined)
              .then(clearAccountData)
              .then(() => location.reload())
          }
          onCancel={() => setOpen(false)}
        />
      )}
    </section>
  );
}
