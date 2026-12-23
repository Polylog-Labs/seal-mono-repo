import { useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronRight,
  Download,
  FileCheck2,
  KeyRound,
  Printer,
} from "lucide-react";
import { PasskeyIcon } from "./PasskeyUnlock";
import {
  PasskeyCancelledError,
  PasskeyMismatchError,
  PasskeyUnsupportedError,
  forgetPasskeyCredential,
  passkeyMethod,
  registerPasskey,
  type RegisteredPasskey,
} from "../../passkey-unlock";
import { nextAccountName } from "../../account-names";
import {
  deviceKeyFromPassword,
  finishPinAccount,
  discardNewAccount,
  finishNewAccount,
  finishPasskeyAccount,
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
import { SetPin } from "./SetPin";
import type { PinSetup } from "../../pin-unlock";
import { appShell, iPhoneApp } from "../../platform/shell";
import { RecoveryWordsSteps } from "./RecoveryWords";
import {
  OwnRecoveryWords,
  RecoveryWordsEditor,
  broughtWords,
  savedAccountFor,
} from "./OwnRecoveryWords";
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
  await downloadText(filename, pdf, "application/pdf");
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

type RecoveryStepsProps = {
  config: Config;
  session: Session;
  onBusy: (busy: boolean) => void;
  done: () => void;
  /** Leave setup now; the deposit gate asks again. */
  later?: () => void;
  start?: 0 | 1;
};

/** The web checks the downloaded PDF. Native export reports completion
 * directly. Both can instead check a handwritten copy without a file. */
export function RecoveryFileSteps({
  config,
  session,
  onBusy,
  done,
  later,
  start = 0,
}: RecoveryStepsProps) {
  /** 0 chooses a method, 1 checks a web download, 2 confirms a completed backup. */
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
      setStep(appShell ? 2 : 1);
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
        <RecoveryWordsSteps
          session={session}
          disabled={!!working}
          onBusy={onBusy}
          download={download}
          onCopied={() => recordRecoverySaved(session, Date.now())}
          done={done}
          later={later}
        />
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
          <button
            type="button"
            className="button secondary full-width"
            disabled={!!working || session.locked}
            onClick={download}
          >
            <Download size={15} /> {t("Can’t find it? Download again")}
          </button>
          <button
            type="button"
            className="text-button account-back"
            disabled={!!working}
            onClick={() => {
              choose("code");
              setStep(0);
            }}
          >
            {t("Back to recovery options")}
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
          {skip}
        </form>
      )}
      {step === 2 && appShell && (
        <div className="account-step">
          <p className="account-success" role="status">
            <Check size={16} aria-hidden="true" />
            {t("Export complete. Keep your recovery file offline.")}
          </p>
          <p className="field-note">
            {t(
              "This app keeps encrypted copies on this device. To back up with relayers, turn on Automatic backup in Settings.",
            )}
          </p>
          <button
            type="button"
            className="button primary full-width"
            onClick={done}
          >
            {t("Done")}
          </button>
        </div>
      )}
      {step === 2 && !appShell && (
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

/** A new account is usable before its optional recovery check. */
export function CreateAccountFlow({
  config,
  editingWords,
  setEditingWords,
  device,
  hasDevicePassword,
  passkeys,
  nextName,
  open,
  onBusy,
  onCreated,
  done,
  restore,
}: {
  config: Config;
  editingWords: boolean;
  setEditingWords: (editing: boolean) => void;
  /** Words brought at signup already have an account: restore it from them instead. */
  restore?: (words: string) => void;
  /** The device password's key, held while an account is unlocked: nothing to type. */
  device: DeviceKey | null;
  /**
   * The account open in this tab. A phone hides the page for the download sheet and the file
   * chooser; when the browser reports that as leaving the page, the account closes and opens again
   * as a new session (use-account-access.ts). The steps after creation save through that one.
   */
  open: Session | null;
  hasDevicePassword: boolean;
  /** Undefined only while checking the platform authenticator. */
  passkeys: boolean | undefined;
  nextName: string;
  onBusy: (busy: boolean) => void;
  onCreated: (
    session: Session,
    vaultKey: Uint8Array,
    device?: DeviceKey,
  ) => Promise<void>;
  done: () => void;
}) {
  const [chosen, setChosen] = useState<NewPassword>({
    password: "",
    ready: false,
  });
  /** The device password, typed while every account is locked. */
  const [current, setCurrent] = useState("");
  const asks = device ? "nothing" : hasDevicePassword ? "current" : "new";
  const [usePassword, setUsePassword] = useState(false);
  const [pending, setPending] = useState<RegisteredPasskey>();
  const method = passkeyMethod();
  const passkeyLabel = method
    ? t("Continue with {method}", { method })
    : t("Continue with a passkey");
  const ready =
    asks === "nothing" || (asks === "current" ? !!current : chosen.ready);
  const [working, setWorking] = useState("");
  const [error, setError] = useState("");
  const [created, setCreated] = useState<Session>();
  // The session this tab holds for the new account, once it reopened; until then the one created.
  const session = created && open?.address === created.address ? open : created;
  const account = useRef<NewAccount | undefined>(undefined);
  useEffect(() => () => discardNewAccount(account.current), []);
  /** The app's advanced signup: recovery words the person brings (OwnRecoveryWords.tsx). */
  const [own, setOwn] = useState("");
  const brought = appShell ? broughtWords(own) : {};
  const ownInvalid = appShell && !!own.trim() && !brought.phrase;
  /** The brought words already have a SEAL account: Restore keeps its history. */
  const [existing, setExisting] = useState(false);
  function changeWords(value: string) {
    setOwn(value);
    setExisting(false);
    setError("");
    setEditingWords(false);
  }
  /** Brought words with saved copies stop here, for Restore. */
  async function freshForBrought() {
    if (!brought.phrase) return true;
    setWorking(en("Looking for an account with these words…"));
    if (!(await savedAccountFor(config, brought.phrase))) return true;
    setExisting(true);
    return false;
  }
  /** Brought words are kept already: no reminder to save them. */
  async function keepBrought(session: Session) {
    if (!brought.phrase) return;
    await recordRecoverySaved(session, Date.now()).catch(() => {});
    setOwn("");
  }
  // A cancelled second prompt can be retried with a fresh tap on iOS. Only
  // abandon an unsaved credential, never one that already protects a wallet.
  const waiting = useRef<RegisteredPasskey | undefined>(undefined);
  function abandonPending() {
    if (waiting.current)
      void forgetPasskeyCredential(waiting.current.credentialId);
    waiting.current = undefined;
  }
  useEffect(() => abandonPending, []);
  async function createWithPasskey() {
    if (working) return;
    setWorking(
      appShell
        ? en("Waiting for Face ID or Touch ID…")
        : en("Waiting for your passkey…"),
    );
    setError("");
    onBusy(true);
    let made = waiting.current;
    waiting.current = undefined;
    try {
      // Only the app takes brought words, and its Face ID prompt needs no fresh tap.
      if (!made && !(await freshForBrought())) return;
      // Keep WebAuthn directly on the tap. No password, KDF or storage reads first.
      made ??= await registerPasskey(nextName);
      const { session, vaultKey } = await finishPasskeyAccount(
        config,
        nextName,
        made,
        brought.phrase,
      );
      made = undefined;
      setPending(undefined);
      await keepBrought(session);
      await onCreated(session, vaultKey);
      setCreated(session);
    } catch (failure) {
      if (made && failure instanceof PasskeyCancelledError) {
        waiting.current = made;
        setPending(made);
      } else {
        if (made) void forgetPasskeyCredential(made.credentialId);
        setPending(undefined);
        setError(
          appShell
            ? accountError(failure)
            : failure instanceof PasskeyUnsupportedError ||
                failure instanceof PasskeyMismatchError
              ? en(
                  "This passkey can’t unlock a wallet here. Use a device password instead.",
                )
              : accountError(failure),
        );
      }
    } finally {
      setWorking("");
      onBusy(false);
    }
  }
  const usePin = iPhoneApp();
  async function createWithPin(setup: PinSetup) {
    if (working || ownInvalid) return;
    setError("");
    setWorking(en("Creating your account…"));
    onBusy(true);
    try {
      if (!(await freshForBrought())) return;
      const { session, vaultKey } = await finishPinAccount(
        config,
        nextName,
        setup,
        brought.phrase,
      );
      await keepBrought(session);
      await onCreated(session, vaultKey);
      setCreated(session);
    } catch (failure) {
      setError(accountError(failure));
    } finally {
      setWorking("");
      onBusy(false);
    }
  }
  // Device discovery can be slow. Only the passkey option needs to wait.
  const checkingPasskey = passkeys === undefined && !pending;
  const showPasskey = !usePassword && (passkeys !== false || !!pending);
  const passwordLabel = t("Use a password instead");
  return (
    <div className="account-flow">
      {!created && usePin && (
        <>
          <div hidden={editingWords}>
            <SetPin
              disabled={!!working || ownInvalid || existing}
              error={say(error)}
              onConfirm={(setup) => void createWithPin(setup)}
            >
              <button
                type="button"
                className="pin-words-link"
                disabled={!!working}
                onClick={() => setEditingWords(true)}
              >
                {own ? <Check size={17} /> : <KeyRound size={17} />}
                {own
                  ? t("Using my recovery words")
                  : t("Use my own recovery words")}
                <ChevronRight size={16} />
              </button>
            </SetPin>
          </div>
          {editingWords && (
            <RecoveryWordsEditor value={own} onApply={changeWords} />
          )}
        </>
      )}
      {!created && !usePin && showPasskey && (
        <div className="account-step account-passkey-signup">
          <h3>
            {pending
              ? t("One more check: confirm the new passkey.")
              : t("Choose how to unlock SEAL on this device.")}
          </h3>
          <button
            type="button"
            className="account-choice primary"
            disabled={checkingPasskey || !!working || ownInvalid}
            aria-busy={checkingPasskey}
            aria-label={pending ? t("Confirm") : passkeyLabel}
            onClick={() => void createWithPasskey()}
          >
            <PasskeyIcon size={24} />
            <span>
              <strong>{pending ? t("Confirm") : passkeyLabel}</strong>
              <small>
                {checkingPasskey
                  ? t("Checking…")
                  : appShell
                    ? t("Unlock with {method} without a SEAL password.", {
                        method: method ?? "Touch ID",
                      })
                    : t("Use a passkey without a SEAL password.")}
              </small>
            </span>
            <ChevronRight size={18} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="account-choice"
            disabled={!!working}
            aria-label={passwordLabel}
            onClick={() => {
              abandonPending();
              setPending(undefined);
              setUsePassword(true);
              setError("");
            }}
          >
            <KeyRound size={24} aria-hidden="true" />
            <span>
              <strong>{passwordLabel}</strong>
              <small>
                {asks === "new"
                  ? t("Set a password just for SEAL.")
                  : t("Your device password will unlock this account.")}
              </small>
            </span>
            <ChevronRight size={18} aria-hidden="true" />
          </button>
          <p className="account-lede">
            {t(
              "Either way, your 24 recovery words let you restore the account on a new device.",
            )}
          </p>
        </div>
      )}
      {!created && !usePin && !showPasskey && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (working || !ready || ownInvalid) return;
            setWorking(en("Creating your account…"));
            setError("");
            onBusy(true);
            void (async () => {
              try {
                if (!(await freshForBrought())) return;
                setWorking(en("Creating your account…"));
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
                  phrase: brought.phrase,
                });
                account.current = pending;
                const created = await finishNewAccount(pending);
                // A weak new password is allowed; SEAL keeps offering to change it.
                if (access === chosen.password)
                  noteDevicePassword(chosen.password, pending.device.kdf);
                recordPasswordCheck(created.address);
                account.current = undefined;
                setCurrent("");
                setChosen({ password: "", ready: false });
                await keepBrought(created);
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
          {asks === "nothing" && (
            <p className="account-lede">
              {t("Your device password will unlock this account.")}
            </p>
          )}
          {asks === "current" && (
            <>
              <p className="account-lede">
                {t("Your device password will unlock this account.")}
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
                  "Choose a password just for SEAL on this device. Keep your 24 recovery words for other devices.",
                )}
              </p>
              <DevicePasswordFields onChange={setChosen} disabled={!!working} />
            </>
          )}
          <button
            className="button primary full-width"
            disabled={!ready || !!working || ownInvalid}
          >
            {t("Create account")}
          </button>
          {passkeys && (
            <button
              type="button"
              className="text-button account-back"
              disabled={!!working}
              onClick={() => {
                setUsePassword(false);
                setError("");
                setChosen({ password: "", ready: false });
                setCurrent("");
              }}
            >
              {t("Change unlock method")}
            </button>
          )}
        </form>
      )}
      {appShell && !usePin && !created && !pending && (
        <OwnRecoveryWords
          value={own}
          onChange={changeWords}
          disabled={!!working}
        />
      )}
      {!editingWords && existing && brought.phrase && !created && (
        <div className="account-note" role="alert">
          <p>
            {t(
              "These words already have a SEAL account. Restore it, to keep its payments and history.",
            )}
          </p>
          {restore && (
            <button
              type="button"
              className="button secondary full-width"
              disabled={!!working}
              onClick={() => restore(brought.phrase!)}
            >
              {t("Restore with these words")}
            </button>
          )}
        </div>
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
      {!usePin && error && (
        <p className="form-error" role="alert">
          {say(error)}
        </p>
      )}
    </div>
  );
}
