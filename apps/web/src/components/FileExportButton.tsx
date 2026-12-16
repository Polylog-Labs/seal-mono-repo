import { useState, type ReactNode } from "react";
import { downloadText } from "../files";
import { say, t } from "../../../shared/i18n/core";

/** A payment remains available for another attempt if a share fails. */
export function FileExportButton({
  file,
  onExport,
  className,
  children,
}: {
  file: { name: string; text: string } | (() => { name: string; text: string });
  onExport?: (file: { name: string; text: string }) => Promise<void>;
  className: string;
  children: ReactNode;
}) {
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  async function save() {
    setError("");
    setSaving(true);
    try {
      const { name, text } = typeof file === "function" ? file() : file;
      if (onExport) await onExport({ name, text });
      else await downloadText(name, text);
    } catch (failure) {
      if (failure instanceof Error && failure.name !== "AbortError")
        setError(failure.message);
    } finally {
      setSaving(false);
    }
  }
  return (
    <>
      <button
        type="button"
        className={className}
        onClick={() => void save()}
        disabled={saving}
      >
        {saving ? t("Saving…") : children}
      </button>
      {error && (
        <p role="alert" className="form-error">
          {say(error)}
        </p>
      )}
    </>
  );
}
