import { useRef, useState } from "react";
import { FileUp } from "lucide-react";
import "./transfer-upload.css";

export function TransferUpload({
  title,
  hint,
  label,
  disabled,
  onFile,
  onMultiple,
}: {
  title: string;
  hint: string;
  label: string;
  disabled?: boolean;
  onFile: (file: File) => void;
  onMultiple: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  return (
    <>
      <button
        type="button"
        className={`transfer-drop${dragging ? " dragging" : ""}`}
        disabled={disabled}
        onClick={() => input.current?.click()}
        onDragOver={(event) => {
          event.preventDefault();
          if (!disabled) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          if (disabled) return;
          if (event.dataTransfer.files.length !== 1) onMultiple();
          else onFile(event.dataTransfer.files[0]);
        }}
      >
        <FileUp size={28} aria-hidden="true" />
        <strong>{title}</strong>
        <span>{hint}</span>
      </button>
      <input
        type="file"
        hidden
        ref={input}
        aria-label={label}
        accept=".sealpayment,application/vnd.sealpool.payment+json,.json,application/json,.txt,text/plain"
        disabled={disabled}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) onFile(file);
        }}
      />
    </>
  );
}
