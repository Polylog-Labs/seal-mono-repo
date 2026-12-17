import { useMemo, useState, type ReactNode } from "react";
import { Check, ClipboardPaste, Link2 } from "lucide-react";
import { pasteText } from "../clipboard";
import { paymentLinkFragment, readPaymentLinkText } from "../seal-payments";
import { TransferUpload } from "./TransferUpload";
import { Modal } from "./Modal";
import { AddressQr } from "./AddressQr";
import { CopyButton } from "./CopyButton";
import { en, say, t } from "../../../shared/i18n/core";

export function PositionReceiveDialog({
  address,
  initialTab,
  busy,
  progress,
  error,
  dismissError,
  file,
  onImport,
  onPaste,
  onRequest,
  open,
  close,
  addresses,
  recoveryNotice,
}: {
  recoveryNotice?: ReactNode;
  address?: string;
  /** The address view: the main address and addresses per payer. */
  addresses?: ReactNode;
  initialTab: "payment" | "address";
  busy: boolean;
  progress?: ReactNode;
  error?: string;
  dismissError: () => void;
  file?: File;
  onImport: (file: File) => void;
  /** A payment link or a payment file's text, pasted. */
  onPaste: (text: string) => void;
  onRequest: () => void;
  open: () => void;
  close: () => void;
}) {
  const [tab, setTab] = useState<"payment" | "address">(initialTab);
  const [text, setText] = useState("");
  const [fileProblem, setFileProblem] = useState("");
  // A whole, readable link: shown as recognised before it's imported.
  const linked = useMemo(() => {
    try {
      return readPaymentLinkText(text);
    } catch {
      return null;
    }
  }, [text]);
  const take = (file: File) => {
    setFileProblem("");
    onImport(file);
  };
  return (
    <Modal
      compact
      stable
      title={
        tab === "address" ? t("Your private address") : t("Receive a transfer")
      }
      close={close}
      locked={!!progress}
      className="account-dialog transaction-modal receive-action-modal position-receive-dialog"
    >
      {progress ??
        (error ? (
          <div className="position-dialog-content">
            <p className="position-request-copy" role="alert">
              {say(error)}
            </p>
            <button className="button secondary" onClick={dismissError}>
              {t("Back to transfer")}
            </button>
          </div>
        ) : (
          <div className="transfer-receive position-receive-body">
            {recoveryNotice}
            <div
              className="segmented-control"
              role="group"
              aria-label={t("Receive options")}
            >
              <button
                aria-pressed={tab === "address"}
                onClick={() => setTab("address")}
              >
                {t("My address")}
              </button>
              <button
                aria-pressed={tab === "payment"}
                onClick={() => setTab("payment")}
              >
                {t("Payment file")}
              </button>
            </div>
            {!address ? (
              <button className="button primary" disabled={busy} onClick={open}>
                {t("Open account")}
              </button>
            ) : tab === "address" && addresses ? (
              addresses
            ) : tab === "address" ? (
              <>
                <AddressQr address={address} />
                <textarea
                  className="position-address-value"
                  aria-label={t("Your private address")}
                  readOnly
                  value={address}
                  rows={2}
                />
                <CopyButton
                  text={address}
                  label={t("Copy private address")}
                  className="button primary full-width"
                />
              </>
            ) : (
              <>
                <div className="receive-options">
                  <button
                    className="button secondary"
                    onClick={onRequest}
                    disabled={busy}
                  >
                    <Link2 size={17} /> {t("Request payment")}
                  </button>
                  <CopyButton
                    text={address}
                    label={t("Copy private address")}
                  />
                </div>
                {file && (
                  <button
                    className="button primary"
                    disabled={busy}
                    onClick={() => onImport(file)}
                  >
                    {t("Import {name}", { name: file.name })}
                  </button>
                )}
                <p className="fine-print">
                  {t(
                    "Most payments arrive by themselves. Open a link or a file here if the sender gave you one.",
                  )}
                </p>
                {/* Open while the account syncs: only importing waits for it. */}
                <div
                  className={`receive-link-field${linked ? " is-link" : ""}`}
                >
                  <textarea
                    aria-label={t("Payment link or file")}
                    placeholder={t("Paste a payment link or drop a file")}
                    rows={3}
                    value={text}
                    maxLength={16384}
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    onChange={(e) => {
                      setText(e.target.value);
                      setFileProblem("");
                    }}
                    onDrop={(event) => {
                      const files = event.dataTransfer.files;
                      if (files.length === 0) return;
                      event.preventDefault();
                      if (files.length !== 1)
                        setFileProblem(
                          en("Drop one encrypted payment at a time."),
                        );
                      else take(files[0]);
                    }}
                  />
                  <div className="receive-link-footer">
                    <span
                      className={`receive-link-status${!linked && text.trim() && !text.trim().startsWith("{") ? " is-unknown" : ""}`}
                      aria-live="polite"
                    >
                      {linked ? (
                        <>
                          <Check size={13} aria-hidden="true" />{" "}
                          {t("Payment link")}
                        </>
                      ) : !text.trim() ? (
                        t("Link or payment file")
                      ) : text.trim().startsWith("{") ? (
                        t("Payment file")
                      ) : (
                        t("Not a whole payment link")
                      )}
                    </span>
                    <button
                      type="button"
                      className="receive-link-paste"
                      onClick={() =>
                        void pasteText().then(
                          (value) => {
                            setText(value.trim().slice(0, 16384));
                            setFileProblem("");
                          },
                          (failure) =>
                            setFileProblem((failure as Error).message),
                        )
                      }
                    >
                      <ClipboardPaste size={14} aria-hidden="true" />{" "}
                      {t("Paste")}
                    </button>
                  </div>
                </div>
                <button
                  className="button primary"
                  // A link waits for the account to finish syncing, then imports by itself.
                  disabled={
                    !text.trim() || (busy && !paymentLinkFragment(text))
                  }
                  onClick={() => onPaste(text)}
                >
                  {t("Import payment")}
                </button>
                <TransferUpload
                  title={t("Drop an encrypted payment here")}
                  hint={t("or choose a .sealpayment or .json file")}
                  label={t("Import encrypted payment")}
                  disabled={busy}
                  onFile={take}
                  onMultiple={() =>
                    setFileProblem(en("Drop one encrypted payment at a time."))
                  }
                />
                {fileProblem && (
                  <p className="fine-print" role="status">
                    {say(fileProblem)}
                  </p>
                )}
              </>
            )}
          </div>
        ))}
    </Modal>
  );
}
