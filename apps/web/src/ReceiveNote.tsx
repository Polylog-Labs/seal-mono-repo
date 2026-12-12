import { formatUtcDateTime } from "./date-time";
import { assetAmount } from "./math";

import { useEffect, useRef, useState } from "react";
import type { DragEvent } from "react";
import {
  ArrowDownToLine,
  ArrowRight,
  Check,
  Copy,
  FileKey2,
  FileUp,
  LockKeyhole,
} from "lucide-react";
import type { TransferSyncSource } from "./sync-progress";
import type { PendingPayment, TokenConfig, TokenSymbol } from "./types";
import { PaymentRequestForm } from "./PaymentRequestForm";
import type { TransferRecord } from "./transfer-records";
import { SettlementNotice } from "./components/SettlementNotice";
import { TransferDeliveryNotice } from "./components/TransferDeliveryNotice";
import { AddressQr } from "./components/AddressQr";
import { CopyButton } from "./components/CopyButton";
import { pasteText } from "./clipboard";
import { readTransferLink } from "./transfer-link";
import { en, plural, say, t } from "../../shared/i18n/core";

const MAX_PAYMENT_BYTES = 1_200_000;

interface Props {
  address: string;
  protocol: TransferSyncSource & {
    token(symbol: TokenSymbol): TokenConfig;
    inspectPayment(text: string): TransferRecord[];
    importPayment(text: string): Promise<PendingPayment[]>;
  };
  network: string;
  chainNow: number;
  busy: boolean;
  progress: string;
  error: string;
  clearError: () => void;
  copy: (text: string, message?: string) => Promise<void>;
  claim: (notes: PendingPayment[]) => Promise<void>;
  initialFile?: File | null;
  initialTab?: "note" | "address" | "request";
  onInitialFileConsumed?: () => void;
}

export function ReceiveNote({
  address,
  protocol,
  network,
  chainNow,
  busy,
  progress,
  error,
  clearError,
  copy,
  claim,
  initialFile,
  initialTab = "note",
  onInitialFileConsumed,
}: Props) {
  const [tab, setTab] = useState<"note" | "address" | "request">(initialTab);
  const [pasting, setPasting] = useState(false);
  const [text, setText] = useState("");
  const [filename, setFilename] = useState("");
  const [payments, setPayments] = useState<PendingPayment[]>([]);
  const payment = payments[0];
  const [checking, setChecking] = useState(false);
  const [failure, setFailure] = useState("");
  const [knownTransfers, setKnownTransfers] = useState<TransferRecord[]>([]);
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const photoInput = useRef<HTMLInputElement>(null);
  const pasteInput = useRef<HTMLTextAreaElement>(null);
  const request = useRef(0);
  const dragDepth = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      request.current++;
    };
  }, []);
  const locked = busy || checking;
  const message = error || failure;
  useEffect(() => {
    if (!text || !protocol.syncProgress) return;
    return protocol.syncProgress.subscribe(() => {
      const phase = protocol.syncProgress.getSnapshot().phase;
      if (phase === "ready" || phase === "incomplete") {
        try {
          setKnownTransfers(protocol.inspectPayment(text));
        } catch {
          /* The file editor may contain incomplete input. */
        }
      }
    });
  }, [protocol, text]);
  function reset() {
    request.current++;
    setPayments([]);
    setFailure("");
    setKnownTransfers([]);
    clearError();
  }
  async function verify(value: string, file?: File) {
    if (locked) return;
    reset();
    const current = request.current;
    setChecking(true);
    setFilename(file?.name || en("Pasted transfer"));
    try {
      const isImage =
        file &&
        (/^image\/(png|jpeg|webp|heic|heif)$/.test(file.type) ||
          /\.(png|jpe?g|webp|heic|heif)$/i.test(file.name));
      if (
        file &&
        !isImage &&
        (!/\.json$/i.test(file.name) || file.size > MAX_PAYMENT_BYTES)
      )
        throw new Error(
          file.size > MAX_PAYMENT_BYTES
            ? en("This transfer file is too large. Maximum size is 1.2 MB.")
            : en("Choose a .json transfer file."),
        );
      const raw = file
        ? isImage
          ? await (
              await import("./transfer-image")
            ).readTransferImage(file, protocol.config)
          : await file.text()
        : value;
      const contents = readTransferLink(raw, protocol.config) || raw;
      if (!mounted.current || current !== request.current) return;
      setText(contents);
      setKnownTransfers(protocol.inspectPayment?.(contents) || []);
      const note = await protocol.importPayment(contents);
      if (mounted.current && current === request.current) {
        setPayments(note);
        setKnownTransfers(protocol.inspectPayment?.(contents) || []);
      }
    } catch (e) {
      if (mounted.current && current === request.current)
        setFailure(
          e instanceof Error
            ? e.message.slice(0, 420)
            : en("Unable to open this transfer."),
        );
    } finally {
      if (mounted.current && current === request.current) setChecking(false);
    }
  }
  useEffect(() => {
    if (!initialFile || busy) return;
    // Defer until after StrictMode's effect replay so a cancelled mount cannot
    // consume the file without verifying it on the active mount.
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      onInitialFileConsumed?.();
      setPasting(false);
      void verify("", initialFile);
    });
    return () => {
      cancelled = true;
    };
  }, [initialFile, busy, protocol]);
  function drop(event: DragEvent) {
    event.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    if (locked) return;
    if (event.dataTransfer.files.length !== 1) {
      reset();
      setFailure(en("Drop one .json transfer file at a time."));
      return;
    }
    setPasting(false);
    void verify("", event.dataTransfer.files[0]);
  }
  const reclaimWait = payments.some(
    (p) => p.role === "refund" && chainNow < p.availableAt,
  );
  return (
    <div className="receive-content">
      <TransferDeliveryNotice protocol={protocol} />
      <div
        className="receive-tabs"
        role="tablist"
        aria-label={t("Receive options")}
      >
        <button
          id="receive-note-tab"
          role="tab"
          aria-selected={tab === "note"}
          aria-controls="receive-note-panel"
          disabled={busy}
          onClick={() => setTab("note")}
        >
          <ArrowDownToLine size={16} /> {t("Receive transfer")}
        </button>
        <button
          id="receive-address-tab"
          role="tab"
          aria-selected={tab === "address"}
          aria-controls="receive-address-panel"
          disabled={busy}
          onClick={() => setTab("address")}
        >
          {t("My address")}
        </button>
        <button
          id="receive-request-tab"
          role="tab"
          aria-selected={tab === "request"}
          aria-controls="receive-request-panel"
          disabled={busy}
          onClick={() => setTab("request")}
        >
          {t("Request payment")}
        </button>
      </div>
      {tab === "request" ? (
        <div
          id="receive-request-panel"
          role="tabpanel"
          aria-labelledby="receive-request-tab"
        >
          <PaymentRequestForm
            config={protocol.config}
            recipient={address}
            copy={copy}
          />
        </div>
      ) : tab === "address" ? (
        <div
          id="receive-address-panel"
          role="tabpanel"
          aria-labelledby="receive-address-tab"
          className="address-panel"
        >
          <p>{t("Share with your friends.")}</p>
          <AddressQr address={address} />
          <label className="form-label" htmlFor="seal-payment-address">
            {t("SEAL payment address")}
          </label>
          <textarea
            id="seal-payment-address"
            aria-label={t("Your SEAL payment address")}
            value={address}
            readOnly
            rows={4}
          />
          <CopyButton
            text={address}
            label={t("Copy address")}
            className="button primary full-width"
          />
          <p className="modal-bottom-note">
            {t("Only use this address for transfers on SEAL.")}
          </p>
        </div>
      ) : (
        <div
          id="receive-note-panel"
          role="tabpanel"
          aria-labelledby="receive-note-tab"
        >
          {knownTransfers
            .filter((record) => record.settlement)
            .map((record) => (
              <SettlementNotice record={record} key={record.commitment} />
            ))}
          {payment ? (
            <>
              <section
                className="received-note"
                aria-label={t("Verified transfer")}
              >
                <div className="received-note-heading">
                  <span className="receive-transfer">
                    <Check size={15} />
                  </span>
                  <span>
                    {payment.role === "recipient"
                      ? t("Verified recipient")
                      : t("Verified sender")}
                  </span>
                  <span className="received-asset">{payment.token}</span>
                </div>
                <div className="received-amount">
                  {assetAmount(
                    payments.reduce((sum, p) => sum + p.amount, 0n),
                    payments[0].token,
                    protocol.token(payments[0].token).decimals,
                  )}
                </div>
                <span className="received-description">
                  {payment.role === "recipient"
                    ? t("Ready to claim")
                    : t("Sender reclaim")}
                </span>
                {payments.length > 1 && (
                  <p className="fine-print">
                    {plural(
                      payments.length,
                      "# part · combine up to 8 notes per proof. Review the transaction count before claiming.",
                      "# parts · combine up to 8 notes per proof. Review the transaction count before claiming.",
                    )}
                  </p>
                )}
                <dl>
                  <div>
                    <dt>{t("Network")}</dt>
                    <dd>{say(network)}</dd>
                  </div>
                  <div>
                    <dt>{t("Destination")}</dt>
                    <dd>{t("Private balance")}</dd>
                  </div>
                </dl>
              </section>
              <div className="received-file">
                <FileKey2 size={18} />
                <span>{say(filename)}</span>
                <button
                  className="text-button"
                  disabled={busy}
                  onClick={() => {
                    reset();
                    setText("");
                    setFilename("");
                    setPasting(false);
                  }}
                >
                  {t("Change")}
                </button>
              </div>
              {reclaimWait && (
                <p className="receive-hint">
                  {t("Reclaim available {date}.", {
                    date: formatUtcDateTime(payment.availableAt),
                  })}
                </p>
              )}
              {message && (
                <div className="form-error" role="alert">
                  {say(message)}
                </div>
              )}
              <button
                className="button primary full-width receive-submit"
                disabled={busy || reclaimWait}
                onClick={() => void claim(payments)}
              >
                {busy && <span className="spinner" />}
                {busy
                  ? /Checking/.test(progress)
                    ? t("Checking transfer status…")
                    : /Claiming|Returning/.test(progress)
                      ? t("Confirming claim…")
                      : t("Creating private proof…")
                  : payment.role === "recipient"
                    ? t("Claim transfer")
                    : t("Reclaim transfer")}
                {!busy && <ArrowRight size={17} />}
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className={`file-drop receive-drop ${dragging ? "dragging" : ""}`}
                data-testid="seal-dropzone"
                disabled={locked}
                onClick={() => fileInput.current?.click()}
                onDragEnter={(e) => {
                  e.preventDefault();
                  if (!locked) {
                    dragDepth.current++;
                    setDragging(true);
                  }
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  e.dataTransfer.dropEffect = locked ? "none" : "copy";
                }}
                onDragLeave={(e) => {
                  e.preventDefault();
                  if (--dragDepth.current <= 0) {
                    dragDepth.current = 0;
                    setDragging(false);
                  }
                }}
                onDrop={drop}
              >
                <span className="receive-drop-icon">
                  {checking ? (
                    <span className="spinner" />
                  ) : (
                    <FileUp size={28} />
                  )}
                </span>
                <strong>
                  {checking
                    ? t("Verifying transfer…")
                    : dragging
                      ? t("Drop to open")
                      : t("Choose note file")}
                </strong>
                <span>
                  {checking
                    ? t("Checking recipient and transfer")
                    : t("Open Files or drop a .json transfer here")}
                </span>
              </button>
              <input
                ref={fileInput}
                className="visually-hidden"
                tabIndex={-1}
                aria-label={t("Upload SEAL transfer")}
                type="file"
                accept=".json,application/json"
                disabled={locked}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (file) {
                    setPasting(false);
                    void verify("", file);
                  }
                }}
              />
              <button
                type="button"
                className="button secondary full-width choose-qr-photo"
                disabled={locked}
                onClick={() => photoInput.current?.click()}
              >
                {t("Choose QR photo")}
              </button>
              <input
                ref={photoInput}
                className="visually-hidden"
                tabIndex={-1}
                aria-label={t("Upload SEAL QR photo")}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/heic,image/heif"
                disabled={locked}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = "";
                  if (file) {
                    setPasting(false);
                    void verify("", file);
                  }
                }}
              />
              <p className="fine-print">
                {t(
                  "From Telegram, WhatsApp or Mail: tap the note link, or save its file to Files / QR image to Photos, then choose it here.",
                )}
              </p>
              <div className="receive-paste-toggle">
                <button
                  className="text-button"
                  disabled={locked}
                  aria-expanded={pasting}
                  onClick={async () => {
                    if (pasting) {
                      setPasting(false);
                      return;
                    }
                    setPasting(true);
                    try {
                      const value = await pasteText();
                      reset();
                      setText(value);
                    } catch (error) {
                      setFailure((error as Error).message);
                      pasteInput.current?.focus();
                    }
                  }}
                >
                  <Copy size={14} />
                  {pasting ? t("Hide pasted transfer") : t("Paste transfer")}
                </button>
              </div>
              {pasting && (
                <div className="receive-paste">
                  <textarea
                    ref={pasteInput}
                    className="file-textarea"
                    aria-label={t("Paste private transfer")}
                    placeholder={t("Paste your private transfer")}
                    value={text}
                    disabled={locked}
                    onChange={(e) => {
                      reset();
                      setText(e.target.value);
                    }}
                  />
                  <button
                    className="button primary full-width"
                    disabled={locked || !text.trim()}
                    onClick={() => void verify(text)}
                  >
                    {t("Verify transfer")} <ArrowRight size={16} />
                  </button>
                </div>
              )}
              {message && (
                <div className="form-error" role="alert">
                  {say(message)}
                </div>
              )}
            </>
          )}
          <p className="modal-bottom-note">
            <LockKeyhole size={12} />
            {t("Recipient-only. Sender reclaim after 7 days.")}
          </p>
        </div>
      )}
    </div>
  );
}
