import { Delete } from "lucide-react";
import { useState, type ReactNode } from "react";
import { t } from "../../../../shared/i18n/core";
import { useHideOnBackground } from "./use-hide-on-background";
import "./pin-pad.css";

const digits = ["1", "2", "3", "4", "5", "6", "7", "8", "9"];

/** One local keypad for setup and verification. Only the count is rendered.
 * There is no form value for WebKit to autocomplete, remember or submit. */
export function PinPad({
  title,
  detail,
  disabled,
  onComplete,
  alternate,
  choice,
  error,
}: {
  title: string;
  detail?: ReactNode;
  disabled: boolean;
  onComplete: (pin: string) => void;
  alternate?: ReactNode;
  choice?: ReactNode;
  error?: string;
}) {
  const [value, setValue] = useState("");
  useHideOnBackground(() => setValue(""));
  function type(key: string) {
    if (disabled) return;
    if (key === "Backspace") return setValue(value.slice(0, -1));
    const next = value + key;
    if (next.length < 6) return setValue(next);
    setValue("");
    onComplete(next);
  }
  const digit = (key: string) => (
    <button
      key={key}
      type="button"
      disabled={disabled}
      onClick={() => type(key)}
    >
      {key}
    </button>
  );
  return (
    <section
      className="pin-pad"
      aria-label={title}
      onKeyDown={(event) => {
        if (event.metaKey || event.altKey || event.ctrlKey) return;
        if (/^[0-9]$/.test(event.key) || event.key === "Backspace") {
          event.preventDefault();
          type(event.key);
        }
      }}
    >
      <h3 aria-live="polite">{title}</h3>
      {choice !== undefined && <div className="pin-choice">{choice}</div>}
      <div
        className="pin-dots"
        role="status"
        aria-label={t("{count} of 6 digits entered", { count: value.length })}
      >
        {[0, 1, 2, 3, 4, 5].map((index) => (
          <span
            key={index}
            aria-hidden="true"
            data-filled={index < value.length || undefined}
          />
        ))}
      </div>
      <div className="pin-detail">
        {error ? <span role="alert">{error}</span> : detail}
      </div>
      <div className="pin-keys">
        {digits.map(digit)}
        {alternate ?? <span />}
        {digit("0")}
        <button
          type="button"
          aria-label={t("Delete digit")}
          disabled={disabled || !value}
          onClick={() => type("Backspace")}
        >
          <Delete size={25} aria-hidden="true" />
        </button>
      </div>
    </section>
  );
}
