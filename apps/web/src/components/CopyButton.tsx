import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { copyText } from "../clipboard";
import { en, say, t } from "../../../shared/i18n/core";

export function CopyButton({
  text,
  label,
  className = "button secondary",
}: {
  text: string;
  label: string;
  className?: string;
}) {
  const [status, setStatus] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  /** The copy failed: the text is shown, selected, for a press-and-hold copy. */
  const [manual, setManual] = useState(false);
  const manualField = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    setStatus("");
    setManual(false);
  }, [text]);
  useEffect(() => {
    const field = manualField.current;
    if (!manual || !field) return;
    field.focus({ preventScroll: true });
    field.setSelectionRange(0, field.value.length);
  }, [manual]);
  return (
    <span className="copy-control">
      <button
        type="button"
        className={className}
        onClick={async () => {
          clearTimeout(timer.current);
          try {
            await copyText(text);
            setStatus(en("Copied"));
            setManual(false);
            timer.current = setTimeout(() => setStatus(""), 2500);
          } catch (error) {
            setStatus((error as Error).message);
            setManual(true);
          }
        }}
      >
        {status === "Copied" ? <Check size={16} /> : <Copy size={16} />}
        {/* Both labels share one cell, the idle one hidden, so the button keeps its width when
            it says Copied and nothing beside it moves. Hidden text isn't part of its name. */}
        <span className="copy-label">
          <span className={status === "Copied" ? "copy-label-idle" : undefined}>
            {say(label)}
          </span>
          <span className={status === "Copied" ? undefined : "copy-label-idle"}>
            {t("Copied")}
          </span>
        </span>
      </button>
      <span
        role="status"
        className={status === "Copied" ? "visually-hidden" : "copy-feedback"}
      >
        {say(status)}
      </span>
      {manual && (
        <textarea
          ref={manualField}
          className="copy-manual"
          readOnly
          rows={3}
          value={text}
          aria-label={say(label)}
          onFocus={(event) =>
            event.currentTarget.setSelectionRange(0, text.length)
          }
        />
      )}
    </span>
  );
}
