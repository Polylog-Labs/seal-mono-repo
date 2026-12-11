import { dateLocale, say, t } from "../../../shared/i18n/core";
export function BackupFeedback({
  syncing,
  error,
  lastSynced,
}: {
  syncing: boolean;
  error: string;
  lastSynced?: number;
}) {
  return (
    <>
      {syncing && (
        <p className="fine-print" role="status">
          <span className="spinner" /> {t("Encrypting your account file…")}
        </p>
      )}
      {lastSynced && (
        <p className="fine-print">
          {t("Account file saved: {date}", {
            date: new Date(lastSynced).toLocaleString(dateLocale()),
          })}
        </p>
      )}
      {error && (
        <div className="form-error" role="alert">
          {say(error)}
        </div>
      )}
      {!syncing && !error && !lastSynced && (
        <p className="fine-print">
          {t(
            "Keep a current account file for each SEAL account. It and its password are all you need to restore.",
          )}
        </p>
      )}
    </>
  );
}
