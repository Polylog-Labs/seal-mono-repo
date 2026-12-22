import { NotificationBell } from "./NotificationBell";
import { useState } from "react";
import {
  ArrowDownLeft,
  CloudUpload,
  Download,
  FolderOpen,
  HardDriveDownload,
  KeyRound,
  ShieldAlert,
} from "lucide-react";
import { backupAge, passwordCheckDue } from "../../account-backup-status";
import { kickAutoBackup } from "../../account-auto-backup";
import { useBackupNeed } from "../../backup-need";
import { backupFolder, folderPermission } from "../../account-folder-backup";
import { accountError, downloadAccountFile } from "./account-actions";
import type { Session } from "../../types";
import {
  paymentsDetail,
  paymentsTitle,
  type ArrivedPayment,
} from "../../payment-arrivals";
import { accountLabel, useSavedAccounts } from "../../saved-accounts";
import { useWeakDevicePassword } from "../../weak-device-password";
import { say, t } from "../../../../shared/i18n/core";
import { recoveryKept } from "../../account-root";
import { appShell } from "../../platform/shell";
import "./auto-backup.css";

/**
 * Account reminders in the header, beside Deposit: payments that arrived by
 * themselves, no backup that holds the account as it is now (file, automatic
 * or folder), a folder that needs permission again, a password check that
 * is due, or a device password that is easy to guess. A dot marks the bell;
 * nothing takes room on the page, and every action stays available either way.
 */
export function NotificationsMenu({
  session,
  checkPassword,
  changePassword,
  openBackup,
  openRecovery,
  payments = [],
  viewPayments,
  dismissPayments,
}: {
  session: Session | null | undefined;
  checkPassword: () => void;
  /** Opens the device password change in the account dock. */
  changePassword?: () => void;
  /** Opens the automatic backup setup in the account dock. */
  openBackup?: () => void;
  openRecovery?: () => void;
  /** Payments received since they were last looked at: one entry for them all. */
  payments?: readonly ArrivedPayment[];
  viewPayments?: (payments: readonly ArrivedPayment[]) => void;
  dismissPayments?: () => void;
}) {
  const { backup, covered, auto, automaticOff, space, filled } =
    useBackupNeed(session);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const { accounts } = useSavedAccounts();
  const name = accountLabel(accounts, session?.address);
  const password = accounts.some(
    (a) => a.id === session?.address && !a.passkeyOnly && !a.hasPin,
  );
  const weak = useWeakDevicePassword() && password;
  if (!session?.vault.access) return null;
  const folder =
    auto.folder.state === "needs-permission" ? auto.folder : undefined;
  // Backup keys derive from the recovery words, so automatic backup works on every SEAL site.
  const offerAutomatic = openBackup && automaticOff;
  const due = password && passwordCheckDue(session.address);
  const recovery = !recoveryKept(session.vault) && openRecovery;
  const count =
    (recovery ? 1 : 0) +
    (payments.length ? 1 : 0) +
    (backup ? 1 : 0) +
    (folder && !covered ? 1 : 0) +
    (space ? 1 : 0) +
    (due ? 1 : 0) +
    (weak ? 1 : 0);
  return (
    <NotificationBell count={count} name={name} hasReminder={!!folder}>
      {(close) => (
        <>
          {recovery && (
            <div className="notification-item">
              <ShieldAlert
                className="notification-icon"
                size={18}
                aria-hidden="true"
              />
              <div>
                <strong>
                  {appShell
                    ? t("Back up your recovery words")
                    : t("Save your recovery file")}
                </strong>
                <p>
                  {t(
                    "Keep your 24 recovery words. You’ll need them if you lose this device.",
                  )}
                </p>
                <button
                  type="button"
                  className="button secondary small-button"
                  onClick={() => {
                    close();
                    recovery();
                  }}
                >
                  {appShell ? t("Back up") : t("Save and check")}
                </button>
              </div>
            </div>
          )}
          {payments.length > 0 && (
            <div className="notification-item notification-payment">
              <ArrowDownLeft
                className="notification-icon"
                size={18}
                aria-hidden="true"
              />
              <div>
                <strong>{say(paymentsTitle(payments))}</strong>
                <p>{say(paymentsDetail(payments))}</p>
                <div className="notification-actions">
                  <button
                    type="button"
                    className="button secondary small-button"
                    onClick={() => {
                      close();
                      viewPayments?.(payments);
                    }}
                  >
                    {t("View")}
                  </button>
                  <button
                    type="button"
                    className="text-button"
                    onClick={() => dismissPayments?.()}
                  >
                    {t("Dismiss")}
                  </button>
                </div>
              </div>
            </div>
          )}
          {folder && (
            <div className="notification-item">
              <FolderOpen
                className="notification-icon"
                size={18}
                aria-hidden="true"
              />
              <div>
                <strong>{t("Allow saving to your folder")}</strong>
                <p>
                  {t(
                    "Your browser asks again before SEAL can update the copy in “{folder}”.",
                    { folder: folder.name },
                  )}
                </p>
                <button
                  type="button"
                  className="button secondary small-button"
                  onClick={() =>
                    void backupFolder(session.address).then(async (record) => {
                      if (
                        record &&
                        (await folderPermission(record.handle, true)) ===
                          "granted"
                      )
                        kickAutoBackup(session, "folder", true);
                    })
                  }
                >
                  {t("Allow")}
                </button>
              </div>
            </div>
          )}
          {space && (
            <div className="notification-item">
              <CloudUpload
                className="notification-icon"
                size={18}
                aria-hidden="true"
              />
              <div>
                <strong>
                  {space === "full"
                    ? t("Automatic backup has stopped")
                    : t("Automatic backup is almost full")}
                </strong>
                <p>
                  {space === "full"
                    ? t(
                        "This account is too large for automatic backup. Save it to a folder or as a file instead.",
                      )
                    : t(
                        "This account fills {percent}% of the space an automatic backup has. Keep a file or folder backup as well.",
                        { percent: Math.round(filled * 100) },
                      )}
                </p>
                {error && !backup && (
                  <p className="notification-error" role="alert">
                    {say(error)}
                  </p>
                )}
                <button
                  type="button"
                  className="button secondary small-button"
                  disabled={working}
                  onClick={() => {
                    setWorking(true);
                    setError("");
                    void downloadAccountFile(session)
                      .catch((failure) => setError(accountError(failure)))
                      .finally(() => setWorking(false));
                  }}
                >
                  <Download size={14} aria-hidden="true" />{" "}
                  {working ? t("Saving…") : t("Save backup")}
                </button>
              </div>
            </div>
          )}
          {backup && (
            <div className="notification-item">
              <HardDriveDownload
                className="notification-icon"
                size={18}
                aria-hidden="true"
              />
              <div>
                <strong>
                  {backup.kind === "none"
                    ? name === undefined
                      ? t("Save a backup of your account")
                      : t("Save a backup of {account}", { account: name })
                    : t("New activity since your backup")}
                </strong>
                <p>
                  {backup.kind === "none"
                    ? t(
                        "With your recovery words, it restores your account and its history on any device.",
                      )
                    : t(
                        "Backed up {age}. Your account is saved on this device; a fresh backup restores it anywhere.",
                        { age: say(backupAge(backup.savedAt)) },
                      )}
                </p>
                {error && (
                  <p className="notification-error" role="alert">
                    {say(error)}
                  </p>
                )}
                <div className="notification-actions">
                  <button
                    type="button"
                    className="button primary small-button"
                    disabled={working}
                    onClick={() => {
                      setWorking(true);
                      setError("");
                      void downloadAccountFile(session)
                        .catch((failure) => setError(accountError(failure)))
                        .finally(() => setWorking(false));
                    }}
                  >
                    <Download size={14} aria-hidden="true" />{" "}
                    {working ? t("Saving…") : t("Save backup")}
                  </button>
                  {offerAutomatic && (
                    <button
                      type="button"
                      className="button secondary small-button"
                      onClick={() => {
                        close();
                        openBackup?.();
                      }}
                    >
                      <CloudUpload size={14} aria-hidden="true" />{" "}
                      {t("Back up automatically")}
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}
          {weak && (
            <div className="notification-item">
              <ShieldAlert
                className="notification-icon"
                size={18}
                aria-hidden="true"
              />
              <div>
                <strong>{t("Your device password is easy to guess")}</strong>
                <p>
                  {appShell
                    ? t(
                        "This password is easy to guess. Choose a stronger one to protect your recovery words.",
                      )
                    : t(
                        "Anyone who copies this browser’s data can try passwords until one opens your accounts and their recovery words. Choose a stronger one.",
                      )}
                </p>
                {changePassword && (
                  <button
                    type="button"
                    className="button secondary small-button"
                    onClick={() => {
                      close();
                      changePassword();
                    }}
                  >
                    {t("Change device password")}
                  </button>
                )}
              </div>
            </div>
          )}
          {due && (
            <div className="notification-item">
              <KeyRound
                className="notification-icon"
                size={18}
                aria-hidden="true"
              />
              <div>
                <strong>{t("Do you still know your device password?")}</strong>
                <p>
                  {name === undefined
                    ? t(
                        "This password unlocks SEAL here. Keep your 24 recovery words to restore it on another device.",
                      )
                    : t(
                        "It unlocks {account} here. Recovery words restore it on other devices.",
                        { account: name },
                      )}
                </p>
                <button
                  type="button"
                  className="button secondary small-button"
                  onClick={() => {
                    close();
                    checkPassword();
                  }}
                >
                  {t("Check now")}
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </NotificationBell>
  );
}
