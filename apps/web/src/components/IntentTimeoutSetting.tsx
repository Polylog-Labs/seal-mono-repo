import { useId, useState } from "react";
import {
  DEFAULT_INTENT_TIMEOUT_MINUTES,
  DEFAULT_RELAYED_TIMEOUT_MINUTES,
  MAX_INTENT_TIMEOUT_MINUTES,
  intentTimeoutMinutes,
  setIntentTimeoutMinutes,
} from "../intent-timeout";
import { en, say, t } from "../../../shared/i18n/core";
import "./intent-timeout-setting.css";

/** Common lifetimes. Zero is the stored "no timeout" value. */
export const INTENT_TIMEOUT_PRESETS = [
  { minutes: 10, label: en("10 min"), name: en("10 minutes") },
  { minutes: 30, label: en("30 min"), name: en("30 minutes") },
  { minutes: 60, label: en("1 h"), name: en("1 hour") },
  { minutes: 1440, label: en("24 h"), name: en("24 hours") },
  { minutes: 0, label: en("No timeout"), name: en("No timeout") },
] as const;

const isPreset = (minutes: number) =>
  INTENT_TIMEOUT_PRESETS.some((preset) => preset.minutes === minutes);

/** Parses the custom field: whole minutes from 0 to the storage limit. */
export function parseIntentTimeout(text: string): number | undefined {
  if (!/^\d+$/.test(text.trim())) return undefined;
  const value = Number(text.trim());
  return value <= MAX_INTENT_TIMEOUT_MINUTES ? value : undefined;
}

export function IntentTimeoutSetting({
  disabled = false,
  onChange,
}: {
  disabled?: boolean;
  onChange?: () => void;
}) {
  const id = useId();
  const [minutes, setMinutes] = useState(intentTimeoutMinutes);
  // Empty while a preset is chosen, so the field reads "Custom".
  const [draft, setDraft] = useState(() =>
    isPreset(minutes) ? "" : String(minutes),
  );
  const [error, setError] = useState("");
  const custom = draft !== "" && !isPreset(minutes);
  function save(value: number) {
    try {
      setIntentTimeoutMinutes(value);
    } catch {
      setError(en("This browser couldn’t save the setting."));
      return;
    }
    setError("");
    setMinutes(value);
    onChange?.();
  }
  return (
    <div className="setting-row intent-timeout-setting">
      <div>
        <strong id={`${id}-label`}>{t("Intent expiration")}</strong>
        <p id={`${id}-description`}>
          {t(
            "How long new proofs and signed intents stay valid. Default: {minutes} min. Actions a relayer sends expire after at most {relayed} min, or sooner if you choose a shorter limit here.",
            {
              minutes: DEFAULT_INTENT_TIMEOUT_MINUTES,
              relayed: DEFAULT_RELAYED_TIMEOUT_MINUTES,
            },
          )}
        </p>
        {minutes === 0 && (
          <p className="intent-timeout-note">
            {t(
              "Applies to your own wallet’s actions. Relayed actions still expire after {minutes} min, and flows that need an expiry keep their own limit.",
              {
                minutes: DEFAULT_RELAYED_TIMEOUT_MINUTES,
              },
            )}
          </p>
        )}
      </div>
      <div className="intent-timeout-control">
        <div
          className="intent-timeout-presets"
          role="radiogroup"
          aria-labelledby={`${id}-label`}
          aria-describedby={`${id}-description`}
        >
          {INTENT_TIMEOUT_PRESETS.map((preset) => (
            <label key={preset.minutes}>
              <input
                type="radio"
                name={`${id}-preset`}
                value={preset.minutes}
                aria-label={say(preset.name)}
                checked={!custom && minutes === preset.minutes}
                disabled={disabled}
                onChange={() => {
                  setDraft("");
                  save(preset.minutes);
                }}
              />
              <span aria-hidden="true">{say(preset.label)}</span>
            </label>
          ))}
        </div>
        <label
          className={`intent-timeout-custom${custom ? " is-active" : ""}${error ? " is-invalid" : ""}`}
        >
          {/* A plain text field: the native number input brings platform
              styling (spinners, autofill tint) that broke this box. */}
          <input
            type="text"
            inputMode="numeric"
            pattern="[0-9]*"
            autoComplete="off"
            spellCheck={false}
            maxLength={String(MAX_INTENT_TIMEOUT_MINUTES).length}
            placeholder={t("Custom")}
            aria-label={t("Custom intent expiration (minutes)")}
            aria-invalid={Boolean(error)}
            aria-describedby={error ? `${id}-error` : undefined}
            value={draft}
            disabled={disabled}
            onChange={(event) => {
              const text = event.target.value.replace(/\D/g, "");
              setDraft(text);
              if (text === "") return setError("");
              const value = parseIntentTimeout(text);
              if (value === undefined)
                return setError(
                  en`Enter whole minutes from 0 to ${MAX_INTENT_TIMEOUT_MINUTES.toLocaleString("en-US")}.`,
                );
              save(value);
            }}
            onBlur={() => {
              // Drop an unfinished or invalid entry and show what's saved.
              setError("");
              setDraft(isPreset(minutes) ? "" : String(minutes));
            }}
          />
          <span aria-hidden="true">{t("min", undefined, "minutes")}</span>
        </label>
        {error && (
          <p className="intent-timeout-error" id={`${id}-error`} role="alert">
            {say(error)}
          </p>
        )}
      </div>
    </div>
  );
}
