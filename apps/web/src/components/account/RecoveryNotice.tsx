import { ShieldAlert } from "lucide-react";
import { t } from "../../../../shared/i18n/core";
import { appShell } from "../../platform/shell";

/** The recovery words unlock automatic backups too. A successful upload cannot dismiss this. */
export function RecoveryNotice({
  urgent,
  open,
  disabled,
}: {
  urgent: boolean;
  open: () => void;
  disabled: boolean;
}) {
  return (
    <aside className="recovery-notice" role={urgent ? "alert" : "status"}>
      <ShieldAlert size={19} aria-hidden="true" />
      <div>
        <strong>
          {urgent ? t("Protect your funds") : t("Before you receive money")}
        </strong>
        <p>
          {urgent
            ? appShell
              ? t(
                  "Without your recovery words, losing this device could cost you your funds.",
                )
              : t(
                  "Without your recovery words, losing access to this browser could cost you your funds.",
                )
            : t(
                "Keep your 24 recovery words. You’ll need them if you lose this device.",
              )}
        </p>
      </div>
      <button
        type="button"
        className="button small-button secondary"
        onClick={open}
        disabled={disabled}
      >
        {appShell ? t("Back up") : t("Save and check")}
      </button>
    </aside>
  );
}
