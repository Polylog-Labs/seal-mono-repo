import { ShieldAlert } from "lucide-react";
import { t } from "../../../../shared/i18n/core";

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
            ? t(
                "Without your recovery words, losing access to this browser could cost you your funds.",
              )
            : t(
                "Your device password only works here. If you lose this device, you’ll need your 24 words.",
              )}
        </p>
      </div>
      <button
        type="button"
        className="button small-button secondary"
        onClick={open}
        disabled={disabled}
      >
        {t("Save and check")}
      </button>
    </aside>
  );
}
