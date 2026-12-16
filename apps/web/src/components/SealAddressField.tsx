import { PendingContent } from "./PendingContent";
import { lazy, Suspense, useLayoutEffect, useRef, useState } from "react";
import { Camera, ClipboardPaste, Eraser, Fingerprint } from "lucide-react";
import type { Config } from "../types";
import { pasteText } from "../clipboard";
import { scanAddress } from "../address-link";
import { en, say, t } from "../../../shared/i18n/core";
const AddressScanner = lazy(() => import("./AddressScanner"));

export function SealAddressField({
  value,
  onChange,
  disabled = false,
  error = "",
  config,
}: {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  error?: string;
  /** Required: every pasted, scanned or linked recipient is validated for this network. */
  config: Config;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  const [scanning, setScanning] = useState(false);
  const [pasteStatus, setPasteStatus] = useState("");
  const closeScanner = () => {
    setScanning(false);
    input.current?.focus();
  };
  const pasteAddress = (text: string) => {
    try {
      // Native long-press Paste also replaces the whole address, regardless of
      // the cursor/selection, and validates links exactly like the Paste button.
      onChange(scanAddress(text));
      setPasteStatus(en("Address pasted"));
    } catch (error) {
      onChange("");
      setPasteStatus((error as Error).message);
    }
  };
  useLayoutEffect(() => {
    const element = input.current;
    if (!element) return;
    const resize = () => {
      element.style.height = "auto";
      element.style.height = `${element.scrollHeight + 2}px`;
    };
    resize();
    let width = element.clientWidth;
    let frame: number | undefined;
    const observer = new ResizeObserver(() => {
      if (element.clientWidth !== width) {
        width = element.clientWidth;
        // Resizing within an observer delivery can trigger a layout loop when
        // Paste becomes Clear or the dialog changes width.
        if (frame !== undefined) cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => {
          frame = undefined;
          resize();
        });
      }
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [value]);
  return (
    <div className="seal-address-field">
      <div className="seal-address-kind">
        <Fingerprint size={16} aria-hidden="true" />
        <span>{t("SEAL payment address")}</span>
        <button
          type="button"
          className="icon-button scan-address-button"
          aria-label={t("Scan SEAL address QR code")}
          disabled={disabled}
          onClick={() => setScanning(true)}
        >
          <Camera size={20} />
        </button>
      </div>
      {scanning && !disabled && (
        <Suspense fallback={<PendingContent label={t("Opening scanner…")} />}>
          <AddressScanner
            config={config}
            close={closeScanner}
            onScan={(address) => {
              onChange(address);
              setPasteStatus("");
              closeScanner();
            }}
          />
        </Suspense>
      )}
      <textarea
        ref={input}
        id="recipient"
        aria-label={t("Recipient SEAL address")}
        aria-invalid={Boolean(error)}
        aria-describedby={error ? "recipient-error" : undefined}
        rows={1}
        placeholder="0x…"
        value={value}
        disabled={disabled}
        spellCheck={false}
        autoComplete="off"
        autoCapitalize="off"
        onChange={(event) => {
          const next = event.target.value;
          const inputType = (event.nativeEvent as InputEvent).inputType;
          // Use the input event rather than keydown so mobile keyboards, Cut,
          // selections and accessibility editing all clear the complete value.
          const deleting =
            inputType?.startsWith("delete") || next.length < value.length;
          onChange(deleting ? "" : next);
          setPasteStatus("");
        }}
        onPaste={(event) => {
          event.preventDefault();
          pasteAddress(event.clipboardData.getData("text/plain"));
        }}
      />
      <button
        type="button"
        className="text-button paste-address"
        disabled={disabled}
        onClick={async () => {
          if (value) {
            onChange("");
            setPasteStatus("");
          } else {
            try {
              pasteAddress(await pasteText());
            } catch (error) {
              setPasteStatus((error as Error).message);
            }
          }
          input.current?.focus();
        }}
      >
        {value ? (
          <>
            <Eraser size={16} aria-hidden="true" /> {t("Clear address")}
          </>
        ) : (
          <>
            <ClipboardPaste size={16} aria-hidden="true" /> {t("Paste address")}
          </>
        )}
      </button>
      <p className="clipboard-status" role="status">
        {say(pasteStatus)}
      </p>
      {error && (
        <p id="recipient-error" className="form-error" role="alert">
          {say(error)}
        </p>
      )}
    </div>
  );
}
