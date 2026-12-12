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
  verifyRecoveryFile,
  type NewAccount,
} from "../../private-account";
import { configuredBackupRelayers } from "../../account-backup-relayer";
import { recoveryFileName, recoveryFilePdf } from "../../account-root";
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
  FlowSteps,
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

const STEPS = [
  en("Device password"),
  en("Recovery file"),
  en("Check"),
] as const;

/**
 * Download the account's recovery file: a printable PDF with its 24 words, which SEAL reads back.
 * Returns its name and the time to record with `recordRecoverySaved`.
 */
export async function downloadRecoveryFile(session: Session, config: Config) {
  const phrase = await recoveryPhrase(session);
  const savedAt = Date.now();
  const filename = recoveryFileName(session.name, savedAt);
  downloadText(
    filename,
    recoveryFilePdf(
      phrase,
      {
        id: session.address,
        name: session.name,
        backupRelayers: configuredBackupRelayers(config),
      },
      savedAt,
    ),
    "application/pdf",
  );
  return { filename, savedAt };
}

/** Records in the account that its recovery file was saved at `savedAt`. */
export async function recordRecoverySaved(session: Session, savedAt: number) {
  session.vault.recoverySavedAt = savedAt;
  await saveVault(session);
}

/**
 * The recovery-file steps on their own: save it, drop it back in to check it, then print it and
 * delete the download: a copy left in Downloads is the easiest one for malware to find.
 */
export function RecoveryFileSteps({
  config,
  session,
  onBusy,
  done,
  later,
  start = 0,
  onStep,
}: {
  config: Config;
  session: Session;
  onBusy: (busy: boolean) => void;
  done: () => void;
  /** Leave setup now; the deposit gate asks again. */
  later?: () => void;
  start?: 0 | 1;
  onStep?: (step: 0 | 1) => void;
}) {
  /** 2: the check passed; print the file and delete the download. */
  const [step, setStepState] = useState<0 | 1 | 2>(start);
  const setStep = (next: 0 | 1) => {
    setStepState(next);
    onStep?.(next);
  };
  const [working, setWorking] = useState("");
  const [error, setError] = useState("");
  const [savedFilename, setSavedFilename] = useState<string>();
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
  const saved =
    Boolean(session.vault.recoverySavedAt) || unrecorded !== undefined;
  const [file, setFile] = useState<File>();
  /** The words typed from the saved file, where a phone can't pick the file itself. */
  const [typing, setTyping] = useState(false);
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
              "Your account is 24 recovery words. This PDF holds them, with instructions. With it, you can restore the account on any device, even if SEAL’s servers are gone.",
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
            className={`button full-width ${saved ? "secondary" : "primary"}`}
            disabled={!!working || session.locked}
            onClick={() =>
              void act(en("Preparing your recovery file…"), async () => {
                const { filename, savedAt } = await downloadRecoveryFile(
                  session,
                  config,
                );
                setSavedFilename(filename);
                try {
                  await recordRecoverySaved(live.current, savedAt);
                } catch (failure) {
                  if (!live.current.locked) throw failure;
                  setUnrecorded(savedAt);
                }
                setStep(1);
              })
            }
          >
            <Download size={16} />
            {saved ? t("Save it again") : t("Save recovery file")}
          </button>
          {saved && (
            <>
              <p className="account-success" role="status">
                <Check size={16} />
                {savedFilename
                  ? t("Saved as {filename}", { filename: savedFilename })
                  : t("Recovery file saved")}
              </p>
              <button
                type="button"
                className="button primary full-width"
                onClick={() => setStep(1)}
              >
                {t("Continue")}
              </button>
            </>
          )}
          {later && (
            <button
              type="button"
              className="text-button account-back"
              onClick={later}
            >
              {t("Do this later (needed before your first deposit)")}
            </button>
          )}
        </div>
      )}
      {step === 1 && (
        <form
          className="account-step"
          onSubmit={(event) => {
            event.preventDefault();
            void act(
              en("Checking your recovery file on this device…"),
              async () => {
                await verifyRecoveryFile(
                  session,
                  typing ? typed : await readRecoveryBytes(file),
                );
                setFile(undefined);
                setTyped("");
                setStepState(2);
              },
            );
          }}
        >
          <span className="account-step-icon">
            <FileCheck2 size={22} />
          </span>
          <h3>{t("Check your recovery file")}</h3>
          <p>
            {typing
              ? t(
                  "Open the file you just saved and type its 24 words, in order. They’re read on this device only; nothing is sent.",
                )
              : touch
                ? t(
                    "Choose the file you just saved, as you would on a new device. It’s read on this device only; nothing is sent.",
                  )
                : t(
                    "Drop the file you just saved here, as you would on a new device. It’s read on this device only; nothing is sent.",
                  )}
          </p>
          {typing ? (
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
            type="button"
            className="text-button"
            disabled={!!working}
            onClick={() => {
              setTyping(!typing);
              setError("");
            }}
          >
            {typing
              ? t("Use my recovery file instead")
              : t("Type the words instead")}
          </button>
          <button
            className="button primary full-width"
            disabled={
              session.locked || (typing ? !typed.trim() : !file) || !!working
            }
          >
            {t("Check recovery file")}
          </button>
          <button
            type="button"
            className="text-button account-back"
            disabled={!!working}
            onClick={() => setStep(0)}
          >
            {t("Back to saving")}
          </button>
          {later && (
            <button
              type="button"
              className="text-button account-back"
              onClick={later}
            >
              {t("Do this later (needed before your first deposit)")}
            </button>
          )}
        </form>
      )}
      {step === 2 && (
        <div className="account-step">
          <span className="account-step-icon">
            <Printer size={22} />
          </span>
          <h3>{t("Print it, then delete the download")}</h3>
          <p className="account-success" role="status">
            <Check size={16} /> {t("Your recovery file works.")}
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
                "Delete it from your Downloads folder, and empty the trash or recycle bin.",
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
  const [step, setStep] = useState(0);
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
      <FlowSteps steps={STEPS} current={step} />
      {step === 0 && (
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
                setStep(1);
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
              "SEAL makes 24 recovery words for your account. They are the account: every key comes from them, and nobody else has them, not even SEAL. There is no email and no reset.",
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
                  "A device password locks them in this browser. It never leaves this device, and it guards your recovery words here, so make it hard to guess.",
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
      {step > 0 && session && (
        <RecoveryFileSteps
          config={config}
          session={session}
          onBusy={onBusy}
          start={step === 2 ? 1 : 0}
          onStep={(sub) => setStep(sub + 1)}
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
