import { useEffect, useRef, useState } from "react";
import {
  Check,
  Download,
  FileCheck2,
  Printer,
  ShieldAlert,
} from "lucide-react";
import { nextAccountName } from "../../account-names";
import {
  deviceKeyFromPassword,
  discardNewAccount,
  finishNewAccount,
  listAccountRecords,
  prepareNewAccount,
  recoveryPhrase,
  verifyRecoveryCode,
  verifyRecoveryFile,
  type NewAccount,
} from "../../private-account";
import { configuredBackupRelayers } from "../../account-backup-relayer";
import {
  readRecoveryFile,
  recoveryFileName,
  recoveryFilePdf,
} from "../../account-root";
import { downloadText } from "../../files";
import { recordPasswordCheck } from "../../account-backup-status";
import { saveVault } from "../../storage";
import {
  DevicePasswordFields,
  SecretField,
  secretInput,
  type NewPassword,
} from "./PasswordFields";
import type { DeviceKey } from "../../account-session";
import { noteDevicePassword } from "../../weak-device-password";
import { accountError, readRecoveryBytes } from "./account-actions";
import {
  FilePicker,
  RECOVERY_FILE_HINT,
  RECOVERY_FILE_TOUCH_HINT,
  RECOVERY_FILE_TYPES,
  savedFilesHint,
  touchDevice,
  Working,
} from "./AccountFlowParts";
import type { Config, Session } from "../../types";
import { en, say, t } from "../../../../shared/i18n/core";
import { Rich } from "../../../../shared/i18n/Rich";

/**
 * Download the account's recovery file: a printable PDF with its 24 words, which SEAL reads back.
 * Returns its name and the time to record with `recordRecoverySaved`.
 */
export async function downloadRecoveryFile(session: Session, config: Config) {
  const phrase = await recoveryPhrase(session);
  const savedAt = Date.now();
  const filename = recoveryFileName(session.name, savedAt);
  const pdf = recoveryFilePdf(
    phrase,
    {
      id: session.address,
      name: session.name,
      backupRelayers: configuredBackupRelayers(config),
    },
    savedAt,
  );
  // The browser cannot tell us whether the download finished. Check the actual
  // attachment locally before offering confirmation with the printed code.
  downloadText(filename, pdf, "application/pdf");
  if ((await readRecoveryFile(pdf)) !== phrase)
    throw new Error(
      "The recovery file couldn’t be checked. Download it again.",
    );

  return { filename, savedAt };
}

/** Records a download attempt. Only the separate check marks recovery verified. */
export async function recordRecoverySaved(session: Session, savedAt: number) {
  const vault = session.vault;
  const previous = vault.recoverySavedAt;
  vault.recoverySavedAt = savedAt;
  try {
    await saveVault(session);
  } catch (error) {
    vault.recoverySavedAt = previous;
    throw error;
  }
}

/**
 * Optional after creation. The code lets people check their download without selecting a file
 * or entering any recovery words. Previously issued sheets still work through the file picker.
 */
export function RecoveryFileSteps({
  config,
  session,
  onBusy,
  done,
  later,
  start = 0,
}: {
  config: Config;
  session: Session;
  onBusy: (busy: boolean) => void;
  done: () => void;
  /** Leave setup now; the deposit gate asks again. */
  later?: () => void;
  start?: 0 | 1;
}) {
  /** 2: the check passed; print the file and delete the download. */
  const [step, setStep] = useState<0 | 1 | 2>(start);
  const [working, setWorking] = useState("");
  const [error, setError] = useState("");
  // A phone can report the page as left while the download sheet is open: the account closes and
  // opens again as a new session (use-account-access.ts). The save is then recorded through the
  // session open now, or, when none is yet, held here until the account is open again.
  const live = useRef(session);
  live.current = session;
  const [unrecorded, setUnrecorded] = useState<number>();
  useEffect(() => {
    if (unrecorded === undefined || session.locked) return;
    let current = true;
    recordRecoverySaved(session, unrecorded).then(
      () => current && setUnrecorded(undefined),
      (failure) => current && setError(accountError(failure)),
    );
    return () => {
      current = false;
    };
  }, [session, unrecorded]);
  const [method, setMethod] = useState<"code" | "file" | "words">("code");
  const [code, setCode] = useState("");
  const [file, setFile] = useState<File>();
  /** The words typed from the saved file, where a phone can't pick the file itself. */
  const typing = method === "words";
  const [typed, setTyped] = useState("");
  const touch = touchDevice();
  const savedHint = touch ? savedFilesHint() : undefined;
  async function act(label: string, action: () => Promise<void>) {
    // The file chooser can return a selection before pageshow reopens this account.
    if (working || session.locked) return;
    setWorking(label);
    setError("");
    onBusy(true);
    try {
      await action();
    } catch (failure) {
      setError(accountError(failure));
    } finally {
      setWorking("");
      onBusy(false);
    }
  }
  function choose(next: typeof method) {
    setError("");
    setMethod(next);
    setFile(undefined);
    setCode("");
    setTyped("");
  }
  const download = () =>
    void act(en("Preparing your recovery file…"), async () => {
      const { savedAt } = await downloadRecoveryFile(session, config);
      try {
        await recordRecoverySaved(live.current, savedAt);
      } catch (failure) {
        if (!live.current.locked) throw failure;
        setUnrecorded(savedAt);
      }
      choose("code");
      setStep(1);
    });
  const skip = later && (
    <button
      type="button"
      className="button secondary full-width"
      disabled={!!working}
      onClick={later}
    >
      {t("Do this later")}
    </button>
  );
  return (
    <>
      {step === 0 && (
        <div className="account-step">
          <span className="account-step-icon">
            <Download size={22} />
          </span>
          <h3>{t("Save your recovery file")}</h3>
          <p>
            {t(
              "This PDF contains your 24 recovery words. Save it before receiving money. You’ll need to check it before your first deposit.",
            )}
          </p>
          <p className="account-warning" role="note">
            <ShieldAlert size={16} aria-hidden="true" />
            <span>
              <Rich
                text="<strong>Anyone with this file controls your funds.</strong> Keep it offline: print it, or put it on an encrypted USB drive kept somewhere safe. Never upload it, email it or photograph it."
                tags={{ strong: (text) => <strong>{text}</strong> }}
              />
            </span>
          </p>
          <button
            type="button"
            className="button primary full-width"
            disabled={!!working || session.locked}
            onClick={download}
          >
            <Download size={16} /> {t("Save recovery file")}
          </button>
          {skip}
        </div>
      )}
      {step === 1 && (
        <form
          className="account-step recovery-check"
          onSubmit={(event) => {
            event.preventDefault();
            void act(
              en("Checking your recovery file on this device…"),
              async () => {
                if (method === "code") await verifyRecoveryCode(session, code);
                else
                  await verifyRecoveryFile(
                    session,
                    typing ? typed : await readRecoveryBytes(file),
                  );
                setFile(undefined);
                setTyped("");
                setCode("");
                setStep(2);
              },
            );
          }}
        >
          <span className="account-step-icon">
            <FileCheck2 size={22} />
          </span>
          <h3>{t("Check your recovery file")}</h3>
          {method === "code" ? (
            <>
              <p>
                {t(
                  "Open the PDF and enter the six digits at the top right. The check stays on this device. You never need to upload the PDF.",
                )}
              </p>
              {savedHint && <p className="field-note">{say(savedHint)}</p>}
              <label className="field setup-code">
                <span>{t("Setup code")}</span>
                <input
                  inputMode="numeric"
                  autoComplete="off"
                  dir="ltr"
                  placeholder="000000"
                  maxLength={6}
                  value={code}
                  onChange={(event) => {
                    setCode(event.target.value.replace(/[^0-9]/g, ""));
                    setError("");
                  }}
                  disabled={!!working}
                />
              </label>
            </>
          ) : typing ? (
            <label className="field">
              <span>{t("Your 24 recovery words, in order")}</span>
              <textarea
                rows={4}
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
                disabled={!!working}
                autoComplete="off"
                {...secretInput}
              />
            </label>
          ) : (
            <>
              <p>
                {t(
                  "Choose your original PDF. SEAL checks it on this device without uploading it.",
                )}
              </p>
              <FilePicker
                label={t("Your recovery file")}
                hint={RECOVERY_FILE_HINT}
                touchHint={RECOVERY_FILE_TOUCH_HINT}
                accept={RECOVERY_FILE_TYPES}
                file={file}
                onChange={setFile}
                disabled={!!working}
              />
              {savedHint && <p className="field-note">{say(savedHint)}</p>}
            </>
          )}
          <button
            className="button primary full-width"
            disabled={
              session.locked ||
              !!working ||
              (method === "code"
                ? code.length !== 6 || unrecorded !== undefined
                : typing
                  ? !typed.trim()
                  : !file)
            }
          >
            {t("Check recovery file")}
          </button>
          {skip}
          <button
            type="button"
            className="text-button account-back"
            disabled={!!working || session.locked}
            onClick={download}
          >
            <Download size={15} /> {t("Can’t find it? Download again")}
          </button>
          <button
            type="button"
            className="text-button account-back"
            disabled={!!working}
            onClick={() => choose(method === "code" ? "file" : "code")}
          >
            {method === "code"
              ? t("No code? Choose a recovery file")
              : t("Use the setup code")}
          </button>
          {method !== "code" && (
            <button
              type="button"
              className="text-button account-back"
              disabled={!!working}
              onClick={() => choose(typing ? "file" : "words")}
            >
              {typing
                ? t("Use my recovery file instead")
                : t("Type the words instead")}
            </button>
          )}
        </form>
      )}
      {step === 2 && (
        <div className="account-step">
          <span className="account-step-icon">
            <Printer size={22} />
          </span>
          <h3>{t("Keep an offline copy")}</h3>
          <p className="account-success" role="status">
            <Check size={16} />{" "}
            {method === "code"
              ? t("Setup code confirmed.")
              : t("Your recovery file works.")}
          </p>
          <p>
            {t(
              "A copy left in your Downloads folder is the easiest one for malware, or anyone else using this computer, to find.",
            )}
          </p>
          <ol className="account-steps-list">
            <li>
              {t(
                "Open the recovery file and print it, or copy it to a USB drive you keep offline.",
              )}
            </li>
            <li>
              {t(
                "Check that your offline copy is readable before deleting the download and emptying the trash.",
              )}
            </li>
          </ol>
          <button
            type="button"
            className="button primary full-width"
            onClick={done}
          >
            {t("Done")}
          </button>
        </div>
      )}
      {working && <Working label={working} />}
      {error && (
        <p className="form-error" role="alert">
          {say(error)}
        </p>
      )}
    </>
  );
}

/**
 * Setup: a device password, then the recovery file and its check. The account is made and
 * saved on this device at the first step; the recovery file can wait, but every deposit waits
 * for it.
 */
export function CreateAccountFlow({
  config,
  device,
  hasAccounts,
  open,
  onBusy,
  onCreated,
  done,
}: {
  config: Config;
  /** The device password's key, held while an account is unlocked: nothing to type. */
  device: DeviceKey | null;
  /**
   * The account open in this tab. A phone hides the page for the download sheet and the file
   * chooser; when the browser reports that as leaving the page, the account closes and opens again
   * as a new session (use-account-access.ts). The steps after creation save through that one.
   */
  open: Session | null;
  /** Other accounts are saved here: the new one takes their device password. */
  hasAccounts: boolean;
  onBusy: (busy: boolean) => void;
  onCreated: (
    session: Session,
    vaultKey: Uint8Array,
    device: DeviceKey,
  ) => Promise<void>;
  done: () => void;
}) {
  const [chosen, setChosen] = useState<NewPassword>({
    password: "",
    ready: false,
  });
  /** The device password, typed while every account is locked. */
  const [current, setCurrent] = useState("");
  const asks = device ? "nothing" : hasAccounts ? "current" : "new";
  const ready =
    asks === "nothing" || (asks === "current" ? !!current : chosen.ready);
  const [working, setWorking] = useState("");
  const [error, setError] = useState("");
  const [created, setCreated] = useState<Session>();
  // The session this tab holds for the new account, once it reopened; until then the one created.
  const session = created && open?.address === created.address ? open : created;
  const account = useRef<NewAccount | undefined>(undefined);
  useEffect(() => () => discardNewAccount(account.current), []);
  return (
    <div className="account-flow">
      {!created && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (working) return;
            setWorking(en("Creating your account…"));
            setError("");
            onBusy(true);
            void (async () => {
              try {
                discardNewAccount(account.current);
                const typed =
                  !device && asks === "current"
                    ? await deviceKeyFromPassword(current)
                    : undefined;
                // A device password chosen before the strength check: offer to change it.
                if (typed) noteDevicePassword(current, typed.kdf);
                const access = device ?? typed ?? chosen.password;
                const pending = await prepareNewAccount(config, access, {
                  name: nextAccountName(await listAccountRecords()),
                });
                account.current = pending;
                const created = await finishNewAccount(pending);
                // A weak new password is allowed; SEAL keeps offering to change it.
                if (access === chosen.password)
                  noteDevicePassword(chosen.password, pending.device.kdf);
                recordPasswordCheck(created.address);
                account.current = undefined;
                setCurrent("");
                await onCreated(created, pending.rawKey, pending.device);
                setCreated(created);
              } catch (failure) {
                setError(accountError(failure));
              } finally {
                setWorking("");
                onBusy(false);
              }
            })();
          }}
        >
          <p className="account-lede">
            {t(
              "No email or wallet needed. You can save your recovery file now or later.",
            )}
          </p>
          {asks === "nothing" && (
            <p className="account-lede">
              {t(
                "Your device password unlocks it, as it does your other accounts.",
              )}
            </p>
          )}
          {asks === "current" && (
            <>
              <p className="account-lede">
                {t(
                  "Enter your device password. It unlocks every account in this browser, this one too.",
                )}
              </p>
              <SecretField
                label={t("Device password")}
                show={t("Show device password")}
                hide={t("Hide device password")}
                value={current}
                onChange={setCurrent}
                autoComplete="current-password"
                disabled={!!working}
                autoFocus
              />
            </>
          )}
          {asks === "new" && (
            <>
              <p className="account-lede">
                {t(
                  "This password unlocks SEAL in this browser. It can’t restore your account on another device.",
                )}
              </p>
              <DevicePasswordFields onChange={setChosen} disabled={!!working} />
            </>
          )}
          <button
            className="button primary full-width"
            disabled={!ready || !!working}
          >
            {t("Create account")}
          </button>
        </form>
      )}
      {session && (
        <RecoveryFileSteps
          config={config}
          session={session}
          onBusy={onBusy}
          done={done}
          later={done}
        />
      )}
      {working && <Working label={working} />}
      {error && (
        <p className="form-error" role="alert">
          {say(error)}
        </p>
      )}
    </div>
  );
}
