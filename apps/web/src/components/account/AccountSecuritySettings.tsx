import { useId, useState } from "react";
import { Download, FileUp, KeyRound, Lock, QrCode, Search } from "lucide-react";
import { backupAge, useBackupState } from "../../account-backup-status";
import {
  AUTO_LOCK_CHOICES,
  autoLockMinutes,
  setAutoLockMinutes,
} from "../../account-session";
import { accountError, downloadAccountFile } from "./account-actions";
import { AutoBackupSettings } from "./AutoBackupSettings";
import { PasskeySettingRow, passkeyUnlockTitle } from "./PasskeyUnlock";
import { usePersistentStorage } from "../../account-auto-backup";
import type { AccountPanel } from "./AccountDock";
import { AccountAvatar } from "./AccountAvatar";
import { sealAddressLabel } from "../SealAddressChip";
import { accountLabel, useSavedAccounts } from "../../saved-accounts";
import { useWeakDevicePassword } from "../../weak-device-password";
import type { Session } from "../../types";
import { en, say, t } from "../../../../shared/i18n/core";
import { recoveryKept } from "../../account-root";
import { appShell, iPhoneApp } from "../../platform/shell";
import "./account-dock.css";

/**
 * Settings → Account: the backup's age, the password, auto-lock and Lock. Self-contained so it can sit anywhere on the page.
 */
export function AccountSecuritySettings({
  session,
  hasAccounts,
  openPanel,
  lock,
  findMissing,
  disabled = false,
}: {
  /** The open account, or null while locked. */
  session: Session | null;
  hasAccounts: boolean;
  openPanel: (panel: AccountPanel) => void;
  /** Opens the AML page, where reports are made. */
  lock: () => void;
  /** Reads every pool log and payment message again for the open account (`rebuild`). */
  findMissing?: () => Promise<unknown>;
  disabled?: boolean;
}) {
  const id = useId();
  const { state } = useBackupState(session);
  const [minutes, setMinutes] = useState(autoLockMinutes);
  const weak = useWeakDevicePassword();
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [looking, setLooking] = useState(false);
  const [searched, setSearched] = useState(false);
  const privateSession = session?.vault.access ? session : null;
  const kept = recoveryKept(privateSession?.vault);
  const persistent = usePersistentStorage();
  const { accounts } = useSavedAccounts();
  const account = accounts.find(
    (saved) => saved.id === privateSession?.address,
  );
  const name = accountLabel(accounts, privateSession?.address);
  // Locked: the one account saved here, by name; with several, any of them.
  const only = accounts.length === 1 ? accounts[0].label : undefined;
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
  return (
    <section
      className="panel settings-panel account-security"
      aria-labelledby={`${id}-title`}
    >
      <div className="panel-heading">
        <h2 id={`${id}-title`}>{t("Account and backup")}</h2>
      </div>
      {!privateSession ? (
        <div className="setting-row">
          <div>
            <strong>
              {hasAccounts
                ? t("Account locked")
                : t("No account on this device")}
            </strong>
            <p>
              {hasAccounts
                ? only === undefined
                  ? t(
                      "Unlock an account to see its backup and change how it opens.",
                    )
                  : t(
                      "Unlock {account} to see its backup and change how it opens.",
                      { account: only },
                    )
                : t(
                    "Create an account, or restore one with its recovery words.",
                  )}
            </p>
          </div>
          <div className="account-setting-actions">
            <button
              type="button"
              className="button primary"
              disabled={busy}
              onClick={() => openPanel("open")}
            >
              <KeyRound size={15} />{" "}
              {hasAccounts ? t("Unlock") : t("Get started")}
            </button>
            <button
              type="button"
              className="button secondary"
              disabled={busy}
              onClick={() => openPanel("restore")}
            >
              <FileUp size={15} /> {t("Restore with recovery words")}
            </button>
          </div>
        </div>
      ) : (
        <>
          {account && (
            <div className="setting-row account-identity">
              <AccountAvatar account={account} size={36} />
              <div>
                <strong>{account.label}</strong>
                <p>
                  {account.address
                    ? appShell
                      ? sealAddressLabel(account.address)
                      : t("{address} · open in this tab", {
                          address: sealAddressLabel(account.address),
                        })
                    : appShell
                      ? t("Open")
                      : t("Open in this tab")}
                </p>
              </div>
            </div>
          )}
          <div className="setting-row">
            <div>
              <strong>{t("Recovery words")}</strong>
              <p className={kept ? undefined : "backup-outdated"}>
                {privateSession.vault.recoveryVerifiedAt
                  ? t(
                      "Checked {age}. Your 24 words restore this account anywhere.",
                      {
                        age: say(
                          backupAge(privateSession.vault.recoveryVerifiedAt),
                        ),
                      },
                    )
                  : kept
                    ? t(
                        "Saved {age}. Your 24 words restore this account anywhere.",
                        {
                          age: say(
                            backupAge(privateSession.vault.recoverySavedAt!),
                          ),
                        },
                      )
                    : appShell
                      ? t(
                          "Your 24 words restore this account on a new device. Choose one backup method before receiving money.",
                        )
                      : t(
                          "Check your recovery words on paper or in a PDF before you shield funds.",
                        )}
              </p>
            </div>
            <div className="account-setting-actions">
              <button
                type="button"
                className={`button ${kept ? "secondary" : "primary"}`}
                disabled={busy}
                onClick={() => openPanel("recovery-file")}
              >
                <KeyRound size={15} />{" "}
                {kept
                  ? t("Show or save again")
                  : appShell
                    ? t("Back up")
                    : t("Save and check")}
              </button>
            </div>
          </div>
          {!appShell && persistent === false && (
            <p className="account-note" role="note">
              {t(
                "This browser may clear SEAL’s data when space is low. Keep your 24 words and an encrypted backup to restore your account.",
              )}
            </p>
          )}
          <div className="setting-row">
            <div>
              <strong>{t("Account file")}</strong>
              <p>
                {t(
                  "This encrypted copy saves payment records your 24 words alone can’t restore.",
                )}
              </p>
              <p
                className={
                  state.kind === "outdated" ? "backup-outdated" : undefined
                }
                aria-live="polite"
              >
                {state.kind === "none"
                  ? t("Not saved from this device yet.")
                  : state.kind === "current"
                    ? t("Up to date · saved {age}.", {
                        age: say(backupAge(state.savedAt)),
                      })
                    : t(
                        "Outdated · saved {age}; your account has changed since.",
                        { age: say(backupAge(state.savedAt)) },
                      )}
              </p>
            </div>
            <button
              type="button"
              className={`button ${state.kind === "current" ? "secondary" : "primary"}`}
              disabled={busy}
              onClick={() =>
                void run(() => downloadAccountFile(privateSession))
              }
            >
              <Download size={15} />{" "}
              {appShell ? t("Save a copy") : t("Download")}
            </button>
          </div>
          <AutoBackupSettings
            session={privateSession}
            openPanel={openPanel}
            disabled={busy}
          />
          {iPhoneApp() && account && (
            <div className="setting-row">
              <div>
                <strong>{t("Account PIN")}</strong>
                <p>
                  {account.hasPin
                    ? t(
                        "Use your six-digit PIN if biometric unlock is unavailable.",
                      )
                    : t("Set a six-digit PIN for this account on your iPhone.")}
                </p>
              </div>
              <button
                type="button"
                className="button secondary"
                disabled={busy}
                onClick={() => openPanel("pin")}
              >
                {account.hasPin ? t("Change PIN") : t("Set up PIN")}
              </button>
            </div>
          )}
          {account?.hasPin ? null : account?.passkeyOnly ? (
            <div className="setting-row">
              <div>
                <strong>{passkeyUnlockTitle()}</strong>
                <p>
                  {appShell
                    ? t(
                        "Changing the faces or fingerprints enrolled on this device disables biometric unlock. Keep your 24 recovery words somewhere safe.",
                      )
                    : t(
                        "Your passkey unlocks SEAL here. Keep your 24 recovery words to restore your account on another device.",
                      )}
                </p>
              </div>
            </div>
          ) : account ? (
            <>
              <div className="setting-row">
                <div>
                  <strong>{t("Device password")}</strong>
                  <p>
                    {appShell
                      ? t(
                          "Only the password on this device changes. If you forget it, restore with your recovery words.",
                        )
                      : t(
                          "Unlocks this browser’s copy only. Forgot it? Your recovery words set a new one.",
                        )}
                  </p>
                  {weak && (
                    <p className="field-note setting-warning" role="status">
                      {appShell
                        ? t(
                            "This password is easy to guess. Choose a stronger one to protect your recovery words.",
                          )
                        : t(
                            "Easy to guess. Change it: it guards your recovery words in this browser.",
                          )}
                    </p>
                  )}
                </div>
                <div className="account-setting-actions">
                  <button
                    type="button"
                    className="button secondary"
                    disabled={busy}
                    onClick={() => openPanel("change-password")}
                  >
                    {t("Change device password")}
                  </button>
                  <button
                    type="button"
                    className="text-button"
                    disabled={busy}
                    onClick={() => openPanel("check-password")}
                  >
                    {t("Test it")}
                  </button>
                </div>
              </div>
              <PasskeySettingRow
                session={privateSession}
                turnOn={() => openPanel("passkey")}
                disabled={busy}
              />
            </>
          ) : null}
          <div className="setting-row">
            <div>
              <strong id={`${id}-lock`}>{t("Auto-lock")}</strong>
              <p>
                {appShell
                  ? t(
                      "Locks when you quit SEAL or after this much time without activity.",
                    )
                  : t(
                      "Locks after this long with no activity in any SEAL tab, and when you close the last one. A reload keeps it open.",
                    )}
              </p>
            </div>
            <div
              className="auto-lock-choices segmented-control"
              role="radiogroup"
              aria-labelledby={`${id}-lock`}
            >
              {AUTO_LOCK_CHOICES.map((choice) => (
                <button
                  key={choice}
                  type="button"
                  role="radio"
                  aria-checked={minutes === choice}
                  disabled={busy}
                  onClick={() => {
                    try {
                      setAutoLockMinutes(choice);
                      setMinutes(choice);
                    } catch {
                      setError(
                        appShell
                          ? en("Couldn’t save this setting. Try again.")
                          : en("This browser couldn’t save the setting."),
                      );
                    }
                  }}
                >
                  {choice < 60
                    ? t("{minutes} min", { minutes: choice })
                    : t("1 h")}
                </button>
              ))}
            </div>
          </div>
          <div className="setting-row">
            <div>
              <strong>{t("Lock now")}</strong>
              <p>
                {appShell
                  ? t("Locks this account immediately on this device.")
                  : account?.passkeyOnly
                    ? t("Closes the account at once, in every SEAL tab.")
                    : name === undefined
                      ? t(
                          "Closes the account at once, in every SEAL tab. Unlock again with your device password.",
                        )
                      : t(
                          "Closes {account} at once, in every SEAL tab. Unlock again with your device password.",
                          { account: name },
                        )}
              </p>
            </div>
            <button
              type="button"
              className="button secondary"
              disabled={busy}
              onClick={lock}
            >
              <Lock size={15} /> {t("Lock")}
            </button>
          </div>
          <div className="setting-row">
            <div>
              <strong>{t("Restore")}</strong>
              <p>
                {t(
                  "Opens another account with its recovery words, or merges this account’s backups and files again.",
                )}
              </p>
            </div>
            <button
              type="button"
              className="button secondary"
              disabled={busy}
              onClick={() => openPanel("restore")}
            >
              <FileUp size={15} /> {t("Restore")}
            </button>
          </div>
          {findMissing && (
            <div className="setting-row">
              <div>
                <strong>{t("Missing payments")}</strong>
                <p aria-live="polite">
                  {searched
                    ? t(
                        "Done. A payment that still hasn’t shown up needs its payment file from the sender.",
                      )
                    : t(
                        "If a payment sent to you hasn’t shown up, read the pool and its payment messages again from the start.",
                      )}
                </p>
              </div>
              <button
                type="button"
                className="button secondary"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    setSearched(false);
                    setLooking(true);
                    try {
                      await findMissing();
                      setSearched(true);
                    } finally {
                      setLooking(false);
                    }
                  })
                }
              >
                <Search size={15} />{" "}
                {looking ? t("Looking…") : t("Look for missing payments")}
              </button>
            </div>
          )}
          {appShell && session && (
            <div className="setting-row">
              <div>
                <strong>{t("Share to another device")}</strong>
                <p>
                  {t(
                    "Moves this account to SEAL on your phone or another computer by QR codes, with no network. The other device chooses Receive from another device.",
                  )}
                </p>
              </div>
              <button
                type="button"
                className="button secondary"
                disabled={busy}
                onClick={() => openPanel("share")}
              >
                <QrCode size={15} /> {t("Share")}
              </button>
            </div>
          )}
        </>
      )}
      {error && (
        <p className="form-error" role="alert">
          {say(error)}
        </p>
      )}
    </section>
  );
}
