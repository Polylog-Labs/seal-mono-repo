import { appShell } from "../../platform/shell";
import { useEffect, useId, useMemo, useRef, useState, type Ref } from "react";
import { Eye, EyeOff, Sparkles } from "lucide-react";
import { normalizePassword } from "../../account-argon2";
import {
  MIN_DEVICE_PASSWORD_BITS,
  passwordStrength,
  suggestPassphrase,
} from "../../password-strength";
import { t } from "../../../../shared/i18n/core";
import { useHideOnBackground } from "./use-hide-on-background";

/** Fields that must never be autocorrected, capitalized or spell-checked. */
export const secretInput = {
  autoCapitalize: "none",
  autoCorrect: "off",
  spellCheck: false,
} as const;

/** One password input with a show/hide toggle. */
export function SecretField({
  label,
  show,
  hide,
  value,
  onChange,
  autoComplete,
  disabled,
  describedBy,
  autoFocus,
  name,
  reveal,
  ref,
  onNext,
}: {
  label: string;
  show: string;
  hide: string;
  value: string;
  onChange: (value: string) => void;
  autoComplete: "new-password" | "current-password" | "off";
  disabled?: boolean;
  describedBy?: string;
  autoFocus?: boolean;
  name?: string;
  /** Shows the value each time this count goes up: a suggested passphrase is read, not typed. */
  reveal?: number;
  ref?: Ref<HTMLInputElement>;
  onNext?: () => void;
}) {
  const id = useId();
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (reveal) setShown(true);
  }, [reveal]);
  useHideOnBackground(() => setShown(false));
  return (
    <div className="secret-field">
      <label htmlFor={id}>{label}</label>
      <div className="secret-input">
        <input
          ref={ref}
          id={id}
          name={name}
          type={shown ? "text" : "password"}
          value={value}
          disabled={disabled}
          autoComplete={autoComplete}
          placeholder={
            autoComplete === "current-password"
              ? t("Your SEAL password")
              : undefined
          }
          aria-describedby={describedBy}
          autoFocus={autoFocus}
          onChange={(event) => onChange(event.target.value)}
          enterKeyHint={onNext ? "next" : undefined}
          onKeyDown={(event) => {
            if (
              onNext &&
              event.key === "Enter" &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault();
              onNext();
            }
          }}
          {...secretInput}
        />
        <button
          type="button"
          className="icon-button"
          aria-label={shown ? hide : show}
          aria-pressed={shown}
          disabled={disabled}
          onClick={() => setShown(!shown)}
        >
          {shown ? <EyeOff size={16} /> : <Eye size={16} />}
        </button>
      </div>
    </div>
  );
}

export interface NewPassword {
  password: string;
  /** Typed twice the same way. A weak one is allowed: SEAL warns, and doesn't block it. */
  ready: boolean;
}

/**
 * Choosing a device password: typed twice. It is all that stands between a copy of this
 * browser's data and the recovery words it holds, and each guess can be checked offline
 * (password-strength.ts), so a meter shows how easy it is to guess and an easy one is warned
 * about, but the choice is the person's. Offers a passphrase of random words.
 */
export function DevicePasswordFields({
  onChange,
  disabled,
}: {
  onChange: (value: NewPassword) => void;
  disabled?: boolean;
}) {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const confirmation = useRef<HTMLInputElement>(null);
  const [suggested, setSuggested] = useState<string>();
  /** How many passphrases were suggested: each one shows both fields. */
  const [suggestions, setSuggestions] = useState(0);
  const hint = useId();
  const strength = useMemo(() => passwordStrength(password), [password]);
  const matches =
    confirm.length > 0 &&
    normalizePassword(confirm) === normalizePassword(password);
  const ready = password.length > 0 && matches;
  useEffect(() => {
    onChange({ password, ready });
  }, [password, ready]);
  const level = strength.strong
    ? "strong"
    : strength.bits >= MIN_DEVICE_PASSWORD_BITS * 0.7
      ? "fair"
      : "weak";
  return (
    <div className="new-password">
      <SecretField
        label={t("Device password")}
        show={t("Show device password")}
        hide={t("Hide device password")}
        value={password}
        onChange={(value) => {
          setPassword(value);
          if (value !== suggested) setSuggested(undefined);
        }}
        autoComplete="new-password"
        disabled={disabled}
        name="new-password"
        onNext={() => confirmation.current?.focus()}
        describedBy={hint}
        reveal={suggestions}
      />
      {password ? (
        <div className="password-strength" data-level={level}>
          <span className="password-meter" aria-hidden="true">
            <span
              style={{
                width: `${Math.min(100, Math.max(6, (strength.bits / MIN_DEVICE_PASSWORD_BITS) * 100))}%`,
              }}
            />
          </span>
          {/* Read out only when the verdict changes, not at every key. */}
          <span className="visually-hidden" role="status">
            {strength.strong
              ? t("Hard to guess. Good.")
              : t("Too easy to guess. Add another word or two.")}
          </span>
          <p id={hint} className="field-note">
            {strength.strong
              ? t("Hard to guess. Good.")
              : strength.warning === "common"
                ? t(
                    "Common passwords and words are guessed first. Add more words.",
                  )
                : strength.warning === "pattern"
                  ? t(
                      "Sequences and repeats like abcd, 1234 or aaaa are guessed first. Add more words.",
                    )
                  : t("Too easy to guess. Add another word or two.")}
          </p>
        </div>
      ) : (
        <p id={hint} className="field-note">
          {appShell
            ? t(
                "Someone with a copy of your data can try passwords offline. Five random words make a strong password.",
              )
            : t(
                "Anyone with a copy of this browser’s data can try passwords offline. Five random words are strong and easy to type.",
              )}
        </p>
      )}
      {suggested && password === suggested && (
        <p className="field-note" role="status">
          {appShell
            ? t("Save this password somewhere safe, then type it again below.")
            : t(
                "Write it down or save it in your password manager, then type it again below. You need it to unlock this browser.",
              )}
        </p>
      )}
      <button
        type="button"
        className="text-button password-suggest"
        disabled={disabled}
        onClick={() => {
          const phrase = suggestPassphrase();
          setSuggested(phrase);
          setSuggestions((count) => count + 1);
          setPassword(phrase);
          // Typed once more, so it is read, not only filled in.
          setConfirm("");
        }}
      >
        <Sparkles size={15} aria-hidden="true" /> {t("Suggest a passphrase")}
      </button>
      <SecretField
        ref={confirmation}
        label={t("Confirm device password")}
        show={t("Show confirm device password")}
        hide={t("Hide confirm device password")}
        value={confirm}
        onChange={setConfirm}
        autoComplete="new-password"
        disabled={disabled}
        name="confirm-password"
        reveal={suggestions}
      />
      {!strength.strong && matches && (
        <p className="field-note password-weak-warning" role="status">
          {appShell
            ? t(
                "This password is easy to guess. Choose a stronger one to protect your recovery words.",
              )
            : t(
                "You can use this password, but it is easy to guess: anyone with a copy of this browser’s data could unlock your account. You can change it later in Settings.",
              )}
        </p>
      )}
      {confirm && !matches && (
        <p className="field-note" role="status">
          {t("Doesn’t match yet.")}
        </p>
      )}
    </div>
  );
}
