import { SetPin } from "./SetPin";
import { iPhoneApp } from "../../platform/shell";
import type { PinSetup } from "../../pin-unlock";
import { markBackupRestorePending } from "../../account-auto-backup";
import { Suspense, lazy, useState } from "react";
import { Check, KeyRound, QrCode } from "lucide-react";
import {
  listAccountRecords,
  restorePrivateAccount,
  restoreWithPin,
} from "../../private-account";
import { nextAccountName } from "../../account-names";
import {
  normalizeRootPhrase,
  readRecoveryFile,
  vaultKeysFromPhrase,
} from "../../account-root";
import { deriveBackupKeys } from "../../account-backup-crypto";
import { backupRelayers, fetchAllBackups } from "../../account-backup-relayer";
import { recordBackup, recordPasswordCheck } from "../../account-backup-status";
import {
  DevicePasswordFields,
  secretInput,
  type NewPassword,
} from "./PasswordFields";
import {
  accountError,
  readChosenFile,
  readRecoveryBytes,
} from "./account-actions";
import {
  FilePicker,
  FlowSteps,
  RECOVERY_FILE_HINT,
  RECOVERY_FILE_TOUCH_HINT,
  RESTORE_FILE_TYPES,
  touchDevice,
  Working,
} from "./AccountFlowParts";
import type { DeviceKey } from "../../account-session";
import { noteDevicePassword } from "../../weak-device-password";
import type { Config, Session } from "../../types";
import { en, plural, say, t } from "../../../../shared/i18n/core";

/** The SEAL app's account transfer by QR codes (AccountTransfer.tsx); never in the website. */
const ReceiveAccount =
  import.meta.env.VITE_SHELL === "app"
    ? lazy(() =>
        import("./AccountTransfer").then((module) => ({
          default: module.ReceiveAccount,
        })),
      )
    : undefined;

const STEPS = [
  en("Recovery words"),
  en("Device password"),
  en("Done"),
] as const;
/** Account files are JSON; the recovery file is a PDF, a page (.html) or its text. */
const accountFile = (file: File) =>
  /\.json$/i.test(file.name) || file.type === "application/json";

interface Found {
  phrase: string;
  id: string;
  backups: { text: string; storedAt: number }[];
  /** The SEAL app's own copies of the account (platform/native.ts), newest first. */
  appCopies: string[];
  backupNote?: string;
  retry: boolean;
  /** It came from another device's screen: the person has not shown they keep the words. */
  received: boolean;
}

/**
 * Restore on any device and any copy of SEAL, in this order: the recovery words (the file
 * dropped in, or typed), then every encrypted backup copy the words open (found on the relayers
 * by a slot the words derive), then the chain itself, walked from the words on the first sync.
 * Only the words are needed; nothing about them is sent.
 */
export function RestoreAccountFlow({
  config,
  device,
  current,
  onBusy,
  beforeMerge,
  onRestored,
  done,
  initialFile,
  initialWords,
}: {
  config: Config;
  /** The device password's key, held while an account is unlocked: no password to choose. */
  device: DeviceKey | null;
  current: Session | null;
  onBusy: (busy: boolean) => void;
  beforeMerge: () => void;
  onRestored: (
    session: Session,
    vaultKey: Uint8Array,
    device?: DeviceKey,
  ) => Promise<void>;
  done: () => void;
  /** Picked before this panel opened (the unlock screen's file button). */
  initialFile?: File;
  /** Typed before this panel opened (words brought to the app's signup). */
  initialWords?: string;
}) {
  const [step, setStep] = useState(0);
  const [file, setFile] = useState<File | undefined>(() =>
    initialFile && !accountFile(initialFile) ? initialFile : undefined,
  );
  const [extra, setExtra] = useState<File | undefined>(() =>
    initialFile && accountFile(initialFile) ? initialFile : undefined,
  );
  /** One picker takes either file: an account file is kept for the next step. */
  const choose = (chosen: File | undefined) => {
    if (chosen && accountFile(chosen)) setExtra(chosen);
    else setFile(chosen);
  };
  const [typed, setTyped] = useState(initialWords ?? "");
  const [typing, setTyping] = useState(!!initialWords);
  /** Receiving the account from another SEAL app's screen (AccountTransfer.tsx). */
  const [receiving, setReceiving] = useState(false);
  const [found, setFound] = useState<Found>();
  const [chosen, setChosen] = useState<NewPassword>({
    password: "",
    ready: false,
  });
  const [working, setWorking] = useState("");
  const [error, setError] = useState("");
  const [restored, setRestored] = useState<{
    merged: boolean;
    skipped: number;
    reasons: string[];
  }>();
  async function act(label: string, action: () => Promise<void>) {
    if (working) return;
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
  /** Step 0's work once the words are known: the account's backups and this app's copies. */
  async function find(phrase: string, received = false) {
    const { root, keys } = await vaultKeysFromPhrase(phrase);
    const id = keys.accountId!;
    setWorking(en("Looking for your encrypted backup…"));
    let backups: Found["backups"] = [];
    let backupNote: string | undefined;
    let retry = false;
    try {
      const relayers = await backupRelayers(config);
      const keys = await deriveBackupKeys(root.backupSecret);
      const result = await fetchAllBackups(keys, relayers);
      backups = result.copies;
      retry = result.unavailable.length > 0;
      if (!retry && !backups.length)
        backupNote = en(
          "No backup copy was found. If you used another relayer, add it in Settings and restore again. Payments others sent you may need their payment files.",
        );
    } catch {
      retry = true;
    }
    if (retry)
      backupNote = en(
        "Some backup relayers could not be checked. While your account is unlocked, SEAL will retry and merge any recovered copies.",
      );
    // Its records came with it: a missing or unreachable backup takes nothing away.
    if (received)
      backupNote = en(
        "Your account came from the other device, with its records. Choose how this device unlocks it.",
      );
    // The SEAL app's own copies of this account, if it kept any (a restore after its
    // storage was cleared): merged like any backup copy.
    const appCopies =
      import.meta.env.VITE_SHELL === "app"
        ? await (await import("../../platform/native"))
            .readAccountCopies(id)
            .catch(() => [])
        : [];
    setFound({ phrase, id, backups, appCopies, backupNote, retry, received });
    setTyped("");
    setStep(1);
  }
  const pin = iPhoneApp();
  function restore(found: Found, setup?: PinSetup) {
    return act(en("Restoring your account…"), async () => {
      // App copies after the relayers' ones: `skippedCopies` indexes `found.backups`.
      const files = [...found.backups.map((b) => b.text), ...found.appCopies];
      const chosenFile = extra && (await readChosenFile(extra));
      const options = {
        current,
        beforeMerge,
        files,
        chosenFile,
        name: nextAccountName(await listAccountRecords()),
        wordsFromDevice: found.received,
      };
      const result = setup
        ? await restoreWithPin(config, found.phrase, setup, options)
        : await restorePrivateAccount(
            config,
            found.phrase,
            device ?? chosen.password,
            options,
          );
      if (found.retry) await markBackupRestorePending(result.session);
      found.phrase = "";
      const newest = Math.max(
        0,
        ...found.backups.flatMap((b, i) =>
          result.skippedCopies.has(i) ? [] : [b.storedAt],
        ),
      );
      if (newest) recordBackup(result.session, newest, "relayer");
      if (result.device) recordPasswordCheck(result.session.address);
      setRestored({
        merged: result.merged,
        skipped: result.skipped,
        reasons: [...new Set(result.skippedCopies.values())],
      });
      await onRestored(
        result.session,
        result.vaultKey,
        result.device ?? undefined,
      );
      // A weak new password is allowed; SEAL keeps offering to change it.
      if (!device && result.device)
        noteDevicePassword(chosen.password, result.device.kdf);
      setStep(2);
    });
  }
  return (
    <div className="account-flow">
      <FlowSteps
        steps={pin ? [STEPS[0], en("PIN"), STEPS[2]] : STEPS}
        current={step}
      />
      {step === 0 && receiving && ReceiveAccount && (
        <Suspense fallback={null}>
          <ReceiveAccount
            onReceived={(phrase, text) => {
              setReceiving(false);
              setExtra(
                new File([text], "SEAL account from another device.json", {
                  type: "application/json",
                }),
              );
              void act(en("Opening your account on this device…"), () =>
                find(normalizeRootPhrase(phrase), true),
              );
            }}
            cancel={() => setReceiving(false)}
          />
        </Suspense>
      )}
      {step === 0 && !receiving && (
        <form
          className="account-step"
          onSubmit={(event) => {
            event.preventDefault();
            void act(
              en("Reading your recovery words on this device…"),
              async () =>
                find(
                  typing
                    ? normalizeRootPhrase(typed)
                    : await readRecoveryFile(await readRecoveryBytes(file)),
                ),
            );
          }}
        >
          <div className="restore-instructions">
            <span className="account-step-icon">
              <KeyRound size={22} />
            </span>
            <p className="account-lede">
              {touchDevice()
                ? t(
                    "Choose your recovery file, or type your 24 recovery words. They are read on this device only.",
                  )
                : t(
                    "Drop your recovery file here, or type your 24 recovery words. They are read on this device only.",
                  )}
            </p>
          </div>
          {typing ? (
            <label className="field recovery-phrase-field">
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
            <FilePicker
              label={t("Your recovery file")}
              hint={RECOVERY_FILE_HINT}
              touchHint={RECOVERY_FILE_TOUCH_HINT}
              accept={RESTORE_FILE_TYPES}
              file={file}
              onChange={choose}
              disabled={!!working}
            />
          )}
          {extra && (
            <p className="field-note" role="status">
              {t(
                "Account file {name} will be merged in. It opens with your recovery words. Add your recovery PDF or type the words.",
                { name: extra.name },
              )}
            </p>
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
          {ReceiveAccount && (
            <button
              type="button"
              className="text-button"
              disabled={!!working}
              onClick={() => {
                setReceiving(true);
                setError("");
              }}
            >
              <QrCode size={14} aria-hidden="true" />{" "}
              {t("Receive from another device")}
            </button>
          )}
          <button
            className="button primary full-width"
            disabled={(typing ? !typed.trim() : !file) || !!working}
          >
            {t("Continue")}
          </button>
        </form>
      )}
      {step === 1 && found && (
        <form
          className="account-step"
          onSubmit={(event) => {
            event.preventDefault();
            if (!pin) void restore(found);
          }}
        >
          <p className="account-lede">
            {found.backups.length
              ? plural(
                  found.backups.length,
                  "Account {id}… · # backup copy found",
                  "Account {id}… · # backup copies found",
                  { id: found.id.slice(0, 10) },
                )
              : t("Account {id}…", { id: found.id.slice(0, 10) })}
          </p>
          {found.backupNote && (
            <p className="field-note">{say(found.backupNote)}</p>
          )}
          {pin ? null : device ? (
            <p>{t("Your device password will unlock this account.")}</p>
          ) : (
            <>
              <p>
                {t(
                  "Choose a password just for SEAL on this device. Keep your 24 recovery words for other devices.",
                )}
              </p>
              <DevicePasswordFields onChange={setChosen} disabled={!!working} />
            </>
          )}
          <details open={Boolean(extra)}>
            <summary>{t("Add an account file too")}</summary>
            <FilePicker
              label={t("Account file (optional)")}
              file={extra}
              onChange={setExtra}
              disabled={!!working}
            />
          </details>
          {pin ? (
            <SetPin
              disabled={!!working}
              error={say(error)}
              onConfirm={(setup) => void restore(found, setup)}
            />
          ) : (
            <button
              className="button primary full-width"
              disabled={(!device && !chosen.ready) || !!working}
            >
              {t("Restore account")}
            </button>
          )}
        </form>
      )}
      {step === 2 && restored && (
        <div className="account-step">
          <p className="account-success" role="status">
            <Check size={16} />{" "}
            {restored.merged
              ? t("Restored and merged with what this device had.")
              : t("Account restored.")}
          </p>
          {restored.skipped > 0 && (
            <p className="field-note">
              {plural(
                restored.skipped,
                "Skipped one unreadable backup copy.",
                "Skipped # unreadable backup copies.",
              )}{" "}
              {restored.reasons.map((reason) => say(reason)).join(" ")}
            </p>
          )}
          <p>
            {t(
              "SEAL now reads the chain from your recovery words to bring back everything the blockchain records for you. This can take a minute.",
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
      {working && <Working label={working} />}
      {error && !(step === 1 && pin) && (
        <p className="form-error" role="alert">
          {say(error)}
        </p>
      )}
    </div>
  );
}
