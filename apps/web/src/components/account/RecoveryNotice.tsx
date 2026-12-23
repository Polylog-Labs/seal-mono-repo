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
    // Keep the reminder and its action in place when sync finds funds.
    <aside
      className="recovery-notice"
      role={urgent ? "alert" : "status"}
      aria-label={urgent ? t("Protect your funds") : undefined}
    >
      <ShieldAlert size={19} aria-hidden="true" />
      <div>
        <strong>{t("Back up your recovery words")}</strong>
        <p>
          {t(
            "Save your 24 words on paper or as a PDF. Without them, you could lose your funds.",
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
