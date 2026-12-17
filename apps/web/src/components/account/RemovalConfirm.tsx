import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, KeyRound } from "lucide-react";
import type { SavedAccount } from "../../account-profile";
import { RemovalVerification } from "../../account-removal";
import {
  PasskeyMismatchError,
  PasskeyUnsupportedError,
  passkeyMethod,
} from "../../passkey-unlock";
import {
  PasskeyIcon,
  usePasskeySupport,
  useSavedPasskey,
} from "./PasskeyUnlock";
import { SecretField } from "./PasswordFields";
import { appShell } from "../../platform/shell";
import { en, say, t } from "../../../../shared/i18n/core";
import "./clear-account.css";

/**
 * Settings and the switcher share this confirmation. A backup acknowledgement
 * and a fresh password or passkey check are both required, even while unlocked.
 */
export function RemovalConfirm({
  accounts,
  label,
  warning,
  check,
  saveBackup,
  confirm,
  working: workingLabel,
  onConfirm,
  onCancel,
  className = "",
}: {
  accounts: readonly SavedAccount[];
  /** The group's accessible name. */
  label: string;
  warning: ReactNode;
  /** What ticking the box says. */
  check: string;
  /** Present while the account is open, so its account file can be saved first. */
  saveBackup?: () => Promise<void>;
  confirm: string;
  working: string;
  onConfirm: (verification: RemovalVerification) => Promise<void>;
  onCancel: () => void;
  className?: string;
}) {
  const root = useRef<HTMLDivElement>(null);
  const start = () => ({
    verification: new RemovalVerification(accounts.map(({ id }) => id)),
    id: accounts[0]?.id,
  });
  const [{ verification, id }, setStep] = useState(start);
  const account = accounts.find((entry) => entry.id === id);
  const supported = usePasskeySupport(true);
  const saved = useSavedPasskey(account?.id);
  const known = supported === false || (supported && saved !== undefined);
  const [usePassword, setUsePassword] = useState(false);
  const [password, setPassword] = useState("");
  const [checked, setChecked] = useState(false);
  const [working, setWorking] = useState("");
  const [error, setError] = useState("");
  const passkey =
    supported && saved && (!usePassword || account?.passkeyOnly) ? saved : null;
  const ready =
    known &&
    !!account &&
    checked &&
    !working &&
    !!(
      passkey ||
      (account.hasPin
        ? /^[0-9]{6}$/.test(password)
        : !account.passkeyOnly && password)
    );
  // The button that opened this group disappears. Keep keyboard navigation here
  // and reveal the controls if the new form grew past the bottom of the screen.
  useLayoutEffect(() => {
    root.current?.focus({ preventScroll: true });
  }, []);
  useLayoutEffect(() => {
    if (known)
      root.current?.scrollIntoView({ block: "nearest", behavior: "instant" });
  }, [known, id, passkey, error]);
  const failed = (failure: unknown, fallback: string) =>
    setError(failure instanceof Error ? failure.message : fallback);
  async function submit() {
    if (!ready) return;
    setError("");
    setWorking(
      passkey
        ? appShell
          ? t("Waiting for Face ID or Touch ID…")
          : t("Waiting for your passkey…")
        : account?.hasPin
          ? t("Checking your PIN…")
          : t("Checking your device password…"),
    );
    setPassword("");
    try {
      await verification.verify(
        passkey
          ? { passkey }
          : account?.hasPin
            ? { pin: password }
            : { password },
      );
      // The switcher can be dismissed while the platform prompt or password check runs.
      if (!root.current) return;
      if (verification.next) {
        setStep({ verification, id: verification.next });
        setUsePassword(false);
        setWorking("");
        return;
      }
      setWorking(workingLabel);
      await onConfirm(verification);
    } catch (failure) {
      // Keep a previous account's successful check on a typo. Restart if the final
      // directory check or the removal itself failed.
      if (verification.next !== id) setStep(start());
      setUsePassword(!account?.passkeyOnly);
      setWorking("");
      if (
        account?.passkeyOnly &&
        (failure instanceof PasskeyUnsupportedError ||
          failure instanceof PasskeyMismatchError)
      )
        setError(
          appShell
            ? en(
                "Try Face ID or Touch ID again, or restore with your 24 recovery words.",
              )
            : en(
                "Try your passkey again or restore with your 24 recovery words.",
              ),
        );
      else failed(failure, en("The account data could not be removed."));
    }
  }
  return (
    <div
      ref={root}
      className={`clear-account-confirm ${className}`.trim()}
      role="group"
      tabIndex={-1}
      aria-label={label}
    >
      <p className="clear-account-warning" role="alert">
        <AlertTriangle size={16} aria-hidden="true" />
        <span>{warning}</span>
      </p>
      {saveBackup && (
        <button
          type="button"
          className="button secondary"
          disabled={!!working}
          onClick={() => {
            setError("");
            void saveBackup().catch((failure) =>
              failed(failure, en("The account file could not be saved.")),
            );
          }}
        >
          {appShell ? t("Save a copy") : t("Download account file first")}
        </button>
      )}
      <label className="clear-account-check">
        <input
          type="checkbox"
          checked={checked}
          disabled={!!working}
          onChange={(event) => {
            setChecked(event.target.checked);
            if (!event.target.checked) {
              setStep(start());
              setUsePassword(false);
              setPassword("");
              setError("");
            }
          }}
        />
        {check}
      </label>
      <div className="removal-auth" aria-busy={!known}>
        {accounts.length > 1 && account && (
          <strong role="status">
            {t("Verify {account}", { account: account.label })}
          </strong>
        )}
        {supported && saved && !account?.passkeyOnly && (
          <div className="removal-method">
            <button
              type="button"
              disabled={!!working}
              aria-pressed={!!passkey}
              onClick={() => {
                setUsePassword(false);
                setPassword("");
                setError("");
              }}
            >
              <PasskeyIcon /> {passkeyMethod() ?? t("Passkey")}
            </button>
            <button
              type="button"
              disabled={!!working}
              aria-pressed={usePassword}
              onClick={() => {
                setUsePassword(true);
                setError("");
              }}
            >
              <KeyRound size={16} aria-hidden="true" />{" "}
              {account?.hasPin ? t("PIN") : t("Device password")}
            </button>
          </div>
        )}
        {known && !passkey && account?.passkeyOnly && (
          <p role="alert">
            {appShell
              ? t(
                  "Try Face ID or Touch ID again, or restore with your 24 recovery words.",
                )
              : t(
                  "Try your passkey again or restore with your 24 recovery words.",
                )}
          </p>
        )}
        {known && !passkey && account?.hasPin && (
          <label className="secret-field">
            {t("Enter your PIN")}
            <input
              key={id}
              type="password"
              inputMode="numeric"
              autoComplete="off"
              maxLength={6}
              value={password}
              disabled={!!working}
              onChange={(event) => {
                setPassword(event.target.value.replace(/[^0-9]/g, ""));
                setError("");
                setUsePassword(true);
              }}
            />
          </label>
        )}
        {known && !passkey && !account?.passkeyOnly && !account?.hasPin && (
          <SecretField
            key={id}
            label={t("Device password")}
            show={t("Show device password")}
            hide={t("Hide device password")}
            value={password}
            onChange={(value) => {
              setPassword(value);
              setError("");
              setUsePassword(true);
            }}
            autoComplete="current-password"
            disabled={!!working}
          />
        )}
      </div>
      {error && (
        <p className="clear-account-error" role="alert">
          {say(error)}
        </p>
      )}
      <div className="clear-account-actions">
        <button
          type="button"
          className="button danger"
          disabled={!ready}
          onClick={() => void submit()}
        >
          {working || confirm}
        </button>
        <button
          type="button"
          className="text-button"
          disabled={!!working}
          onClick={onCancel}
        >
          {t("Cancel")}
        </button>
      </div>
    </div>
  );
}
