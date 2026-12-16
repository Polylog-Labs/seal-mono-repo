import { useId, useState } from "react";
import { Check, FileUp } from "lucide-react";
import { en, say, t } from "../../../../shared/i18n/core";
import { appleWebKit } from "../../../../shared/apple-webkit";

export function FlowSteps({
  steps,
  current,
}: {
  steps: readonly string[];
  current: number;
}) {
  return (
    <ol
      className="flow-steps"
      aria-label={t("Step {step} of {total}", {
        step: current + 1,
        total: steps.length,
      })}
    >
      {steps.map((step, index) => (
        <li
          key={step}
          className={
            index < current ? "done" : index === current ? "current" : ""
          }
          aria-current={index === current ? "step" : undefined}
        >
          <span className="flow-step-mark" aria-hidden="true">
            {index < current ? <Check size={12} /> : index + 1}
          </span>
          <span className="flow-step-label">{say(step)}</span>
        </li>
      ))}
    </ol>
  );
}

/** A file input styled as a drop target; the file never leaves the browser. */
export function FilePicker({
  label,
  file,
  onChange,
  disabled,
  accept = ".json,application/json",
  hint = en("Choose a .json file"),
  touchHint = en("Tap to choose the file"),
}: {
  label: string;
  file?: File;
  onChange: (file: File | undefined) => void;
  disabled?: boolean;
  accept?: string;
  hint?: string;
  /** The hint on a phone or tablet, where nothing can be dropped. */
  touchHint?: string;
}) {
  const id = useId();
  const [over, setOver] = useState(false);
  const touch = touchDevice();
  return (
    <div
      className={`file-picker${over ? " drag-over" : ""}${touch ? " touch" : ""}`}
      onDragOver={(event) => {
        if (disabled) return;
        event.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(event) => {
        event.preventDefault();
        setOver(false);
        if (!disabled) onChange(event.dataTransfer.files?.[0]);
      }}
    >
      <label htmlFor={id} className={file ? "chosen" : ""}>
        <FileUp size={18} aria-hidden="true" />
        <span>
          <strong>{file ? file.name : label}</strong>
          <small>
            {file
              ? t("Choose a different file")
              : say(touch ? touchHint : hint)}
          </small>
        </span>
      </label>
      <input
        id={id}
        type="file"
        accept={accept}
        aria-label={label}
        disabled={disabled}
        onChange={(event) => {
          onChange(event.target.files?.[0]);
          event.target.value = "";
        }}
      />
    </div>
  );
}

/** The recovery PDF or the literal words. */
export const RECOVERY_FILE_TYPES = ".pdf,application/pdf,.txt,text/plain";
/** What the file pickers say the recovery file is. */
export const RECOVERY_FILE_HINT = en(
  "Drop your recovery file here, or choose it",
);
/** The recovery file hint on a phone or tablet. */
export const RECOVERY_FILE_TOUCH_HINT = en("Tap to choose it from your files");

/**
 * Where a phone keeps what this browser saved, for the step that reads the recovery file back.
 * iPhone browsers other than Safari save into their own folder in the Files app.
 */
export function savedFilesHint(
  apple = appleWebKit(),
  ua = typeof navigator === "undefined" ? "" : navigator.userAgent,
) {
  if (apple && apple.device !== "mac") {
    if (apple.safari)
      return en("Saved files are in the Files app, under Downloads.");
    if (/CriOS/.test(ua))
      return apple.device === "ipad"
        ? en("Saved files are in the Files app, under On My iPad › Chrome.")
        : en("Saved files are in the Files app, under On My iPhone › Chrome.");
    return en("Saved files are in the Files app.");
  }
  if (/Android/.test(ua)) return en("Saved files are in Downloads.");
  return undefined;
}

/** Restore files: the recovery file and, optionally, account files (.json). */
export const RESTORE_FILE_TYPES = `${RECOVERY_FILE_TYPES},.json,application/json`;

/**
 * A button that opens the device's file picker at once: on a phone there is nothing to drag a
 * file from. The invisible input covers the button, so a tap lands on it directly.
 */
export function FileButton({
  label,
  onFile,
  disabled,
  accept = RESTORE_FILE_TYPES,
  className = "button secondary full-width",
}: {
  label: string;
  onFile: (file: File) => void;
  disabled?: boolean;
  accept?: string;
  className?: string;
}) {
  return (
    <span className={`file-button ${className}`} aria-disabled={disabled}>
      <FileUp size={16} aria-hidden="true" />
      <span>{label}</span>
      <input
        type="file"
        accept={accept}
        aria-label={label}
        disabled={disabled}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) onFile(file);
        }}
      />
    </span>
  );
}

/** Phones and tablets have no files to drag in. */
export const touchDevice = () => {
  try {
    return window.matchMedia("(pointer: coarse)").matches;
  } catch {
    return false;
  }
};

export function Working({ label }: { label: string }) {
  return (
    <div className="progress-inline" role="status">
      <span className="spinner" aria-hidden="true" />
      {say(label)}
    </div>
  );
}
