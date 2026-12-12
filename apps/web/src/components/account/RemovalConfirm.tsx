import { useState, type ReactNode } from "react";
import { AlertTriangle } from "lucide-react";
import { en, say, t } from "../../../../shared/i18n/core";
import "./clear-account.css";

/**
 * The confirm step before account data leaves this browser, in place (no
 * dialog): a warning, an offer to download the account file first, and a box
 * to tick before the button works. The download doesn't tick it: the box asks
 * for the recovery words, which the file can't open without. Settings' "Clear
 * account data" and the switcher's "Remove from this device" both use it.
 */
export function RemovalConfirm({
  label,
  warning,
  check,
  saveBackup,
  confirm,
  working: workingLabel,
  onConfirm,
  onCancel,
  className = "",
}: {
  /** The group's accessible name. */
  label: string;
  warning: ReactNode;
  /** What ticking the box says. */
  check: string;
  /** Present while the account is open, so its account file can be saved first. */
  saveBackup?: () => Promise<void>;
  confirm: string;
  working: string;
  onConfirm: () => Promise<void>;
  onCancel: () => void;
  className?: string;
}) {
  const [checked, setChecked] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const failed = (failure: unknown, fallback: string) =>
    setError(failure instanceof Error ? failure.message : fallback);
  return (
    <div
      className={`clear-account-confirm ${className}`.trim()}
      role="group"
      aria-label={label}
    >
      <p className="clear-account-warning" role="alert">
        <AlertTriangle size={16} aria-hidden="true" />
        <span>{warning}</span>
      </p>
      {saveBackup && (
        <button
          type="button"
          className="button secondary"
          disabled={working}
          onClick={() => {
            setError("");
            void saveBackup().catch((failure) =>
              failed(failure, en("The account file could not be saved.")),
            );
          }}
        >
          {t("Download account file first")}
        </button>
      )}
      <label className="clear-account-check">
        <input
          type="checkbox"
          checked={checked}
          disabled={working}
          onChange={(event) => setChecked(event.target.checked)}
        />
        {check}
      </label>
      {error && (
        <p className="clear-account-error" role="alert">
          {say(error)}
        </p>
      )}
      <div className="clear-account-actions">
        <button
          type="button"
          className="button danger"
          disabled={!checked || working}
          onClick={() => {
            setWorking(true);
            setError("");
            // Success hands over to the caller: the page reloads, or this step goes away.
            void onConfirm().catch((failure) => {
              setWorking(false);
              failed(failure, en("The account data could not be removed."));
            });
          }}
        >
          {working ? workingLabel : confirm}
        </button>
        <button
          type="button"
          className="text-button"
          disabled={working}
          onClick={onCancel}
        >
          {t("Cancel")}
        </button>
      </div>
    </div>
  );
}
