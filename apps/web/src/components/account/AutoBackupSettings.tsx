import { useEffect, useState } from "react";
import { CloudUpload, FolderOpen } from "lucide-react";
import {
  backupAge,
  forgetBackupRecord,
  useBackupState,
  type BackupState,
} from "../../account-backup-status";
import {
  backupChoice,
  forgetBackupSecret,
  onBackupKeysChanged,
} from "../../account-backup-keys";
import { kickAutoBackup, useAutoBackupStatus } from "../../account-auto-backup";
import {
  backupFolder,
  chooseBackupFolder,
  folderBackupSupported,
  folderPermission,
  forgetBackupFolder,
} from "../../account-folder-backup";
import { appShell } from "../../platform/shell";
import { accountError } from "./account-actions";
import type { AccountPanel } from "./AccountDock";
import type { Session } from "../../types";
import { en, say, t } from "../../../../shared/i18n/core";
import "./auto-backup.css";

/** Why relayer backup can't run for this account, if it can't. Backups derive from the recovery
 * words, so they work on every site and mirror. */
export async function relayerBackupBlocked(session: Session) {
  if (!session.vault.keys.backupSecret)
    return en(
      "This account has no recovery words, so it can’t be backed up automatically. Create a new account.",
    );
  return undefined;
}

/** From this much of the fixed backup size, Settings says so. */
export const BACKUP_FULL_WARNING = 0.7;

const age = (state: Exclude<BackupState, { kind: "none" }>) =>
  say(backupAge(state.savedAt));

/**
 * Settings rows for the automatic backups: the encrypted relayer copy and the
 * folder copy. Each says where things stand in a sentence; nothing here
 * blocks the page or asks twice.
 */
export function AutoBackupSettings({
  session,
  openPanel,
  disabled,
}: {
  session: Session;
  openPanel: (panel: AccountPanel) => void;
  disabled: boolean;
}) {
  const { relayer, folder } = useBackupState(session);
  const status = useAutoBackupStatus(session);
  const [choice, setChoice] = useState<"on" | "off" | "unset">();
  const [blocked, setBlocked] = useState<string>();
  const [folderName, setFolderName] = useState<string>();
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    const load = () => {
      void backupChoice(session).then((next) => active && setChoice(next));
      void relayerBackupBlocked(session).then(
        (next) => active && setBlocked(next),
      );
      void backupFolder(session.address).then(
        (record) => active && setFolderName(record?.name),
      );
    };
    load();
    const stop = onBackupKeysChanged(
      (changed) => changed === session && load(),
    );
    return () => {
      active = false;
      stop();
    };
  }, [session, working]);
  async function run(action: () => Promise<void>) {
    if (working) return;
    setWorking(true);
    setError("");
    try {
      await action();
    } catch (failure) {
      if (!(failure instanceof Error && failure.name === "AbortError"))
        setError(accountError(failure));
    } finally {
      setWorking(false);
    }
  }
  const busy = disabled || working;
  const on = choice === "on";
  const filled =
    status.relayer.state === "saved" ? (status.relayer.filled ?? 0) : 0;
  const relayerLine = on
    ? status.relayer.state === "saving"
      ? t("On · backing up now…")
      : status.relayer.state === "retrying" ||
          status.relayer.state === "unavailable"
        ? t("On · {status}", {
            status: say(
              status.relayer.state === "retrying"
                ? status.relayer.message
                : status.relayer.reason,
            ),
          })
        : relayer.kind === "none"
          ? t(
              "On · the first backup is on its way. Encrypted with your recovery words; relayers can’t read it.",
            )
          : status.relayer.state === "saved" && status.relayer.full
            ? t("A copy was saved. Another relayer’s backup storage is full.")
            : relayer.kind === "current"
              ? t(
                  "On · backed up {age}. Encrypted with your recovery words; relayers can’t read it.",
                  { age: age(relayer) },
                )
              : t(
                  "On · last backup {age}; the next one is on its way. Encrypted with your recovery words; relayers can’t read it.",
                  { age: age(relayer) },
                )
    : blocked === undefined
      ? t(
          "An encrypted copy that relayers keep for you, refreshed every 6 to 24 hours and soon after a payment to you arrives. Your recovery words find and open it on any device.",
        )
      : say(blocked);
  const folderStatus = status.folder;
  const folderLine = !folderName
    ? t(
        "Keep an up-to-date copy of your account file in a folder you choose, such as one your cloud drive syncs.",
      )
    : folderStatus.state === "needs-permission"
      ? t("Saving to “{folder}” is paused until you allow it again.", {
          folder: folderName,
        })
      : folderStatus.state === "retrying"
        ? say(folderStatus.message)
        : folder.kind === "none"
          ? t("Saving to “{folder}” · first save on its way.", {
              folder: folderName,
            })
          : folder.kind === "current"
            ? t("Saving to “{folder}” · backed up {age}.", {
                folder: folderName,
                age: age(folder),
              })
            : t(
                "Saving to “{folder}” · last backup {age}; the next one is on its way.",
                { folder: folderName, age: age(folder) },
              );
  return (
    <>
      <div className="setting-row">
        <div>
          <strong>{t("Automatic backup")}</strong>
          <p aria-live="polite">{relayerLine}</p>
          {on && relayer.kind !== "none" && relayer.singleDestination && (
            <p role="status">
              {t(
                "Only one relayer confirmed the last backup. Keep a separate file or folder copy.",
              )}
            </p>
          )}
          {on && filled >= BACKUP_FULL_WARNING && (
            <p role="status">
              {t(
                "This account fills {percent}% of the space an automatic backup has. Keep a file or folder backup as well.",
                { percent: Math.round(filled * 100) },
              )}
            </p>
          )}
        </div>
        <div className="account-setting-actions">
          {on ? (
            <>
              <button
                type="button"
                className="button secondary"
                disabled={busy || status.relayer.state === "saving"}
                onClick={() => kickAutoBackup(session, "relayer", true)}
              >
                <CloudUpload size={15} /> {t("Back up now")}
              </button>
              <button
                type="button"
                className="text-button"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await forgetBackupSecret(session);
                    forgetBackupRecord(session.address, "relayer");
                  })
                }
              >
                {t("Turn off")}
              </button>
            </>
          ) : (
            !blocked &&
            choice !== undefined && (
              <button
                type="button"
                className="button secondary"
                disabled={busy}
                onClick={() => openPanel("backup")}
              >
                <CloudUpload size={15} /> {t("Turn on")}
              </button>
            )
          )}
        </div>
      </div>
      {appShell && (
        // The app keeps its own copies (account-folder-backup.ts): always on, nothing to choose.
        <div className="setting-row">
          <div>
            <strong>{t("Saved in this app")}</strong>
            <p aria-live="polite">
              {folderStatus.state === "retrying"
                ? say(folderStatus.message)
                : folder.kind === "current"
                  ? t(
                      "An encrypted copy of your account, kept by the app on this device · updated {age}.",
                      { age: age(folder) },
                    )
                  : t(
                      "An encrypted copy of your account, kept by the app on this device · the next update is on its way.",
                    )}
            </p>
          </div>
        </div>
      )}
      {!appShell && folderBackupSupported() && (
        <div className="setting-row">
          <div>
            <strong>{t("Save to a folder")}</strong>
            <p aria-live="polite">{folderLine}</p>
          </div>
          <div className="account-setting-actions">
            {folderName && folderStatus.state === "needs-permission" && (
              <button
                type="button"
                className="button secondary"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const record = await backupFolder(session.address);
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
            )}
            <button
              type="button"
              className="button secondary"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await chooseBackupFolder(session.address);
                  forgetBackupRecord(session.address, "folder");
                  kickAutoBackup(session, "folder", true);
                })
              }
            >
              <FolderOpen size={15} />{" "}
              {folderName ? t("Change folder") : t("Choose folder")}
            </button>
            {folderName && (
              <button
                type="button"
                className="text-button"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await forgetBackupFolder(session.address);
                    forgetBackupRecord(session.address, "folder");
                    kickAutoBackup(session, "folder");
                  })
                }
              >
                {t("Stop")}
              </button>
            )}
          </div>
        </div>
      )}
      {error && (
        <p className="form-error" role="alert">
          {say(error)}
        </p>
      )}
    </>
  );
}
