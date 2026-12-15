import { Download, FileKey2, Mail, Send, ShieldCheck } from "lucide-react";
import { illustrations } from "../../../shared/illustrations";
import { TransferReceipt, type TransferSummary } from "./TransferReceipt";
import { Tag } from "./TokenBadge";
import { FileExportButton } from "./FileExportButton";
import type { Contact } from "../contacts";
import type { ReactNode } from "react";
import { CopyButton } from "./CopyButton";
import { en, say, t } from "../../../shared/i18n/core";

export function TransferSuccess({
  receipt: transferReceipt,
  text: transferText = "",
  filename: transferName = "seal-transfer.json",
  chainId,
  contacts = [],
  busy = false,
  partialPayment,
  onSave: saveContact,
  copy,
  sharing,
}: {
  receipt?: TransferSummary;
  text?: string;
  filename?: string;
  chainId: number;
  contacts?: Contact[];
  busy?: boolean;
  partialPayment?: string;
  onSave: (address: string, name: string) => Promise<void>;
  copy: (text: string, message: string) => Promise<void>;
  sharing?: ReactNode;
}) {
  return (
    <div className="transfer-success">
      {partialPayment && (
        <div className="form-error" role="alert">
          {say(partialPayment)}
        </div>
      )}
      <div className="success-mark">
        <img
          className="transfer-mascot"
          src={illustrations.transfer}
          alt={t("Two seals making a private transfer")}
          width="400"
          height="200"
        />
      </div>
      {transferReceipt && (
        <TransferReceipt
          receipt={transferReceipt}
          chainId={chainId}
          contacts={contacts}
          busy={busy}
          onSave={saveContact}
        />
      )}
      <p role="status">
        {transferReceipt?.delivery === "automatic"
          ? t(
              "Your recipient can find this transfer on their next sync, or open the note you share below.",
            )
          : t(
              "Share the note with your recipient. They can open it in Receive to claim the transfer.",
            )}
      </p>
      {sharing ?? (
        <details
          className="transfer-file-details"
          open={transferReceipt?.delivery !== "automatic"}
        >
          <summary>{t("Private transfer file and sharing")}</summary>
          <p className="fine-print">
            {t(
              "Share only with the intended recipient. The note is encrypted, but its public transaction references can still reveal payment activity.",
            )}
          </p>
          <div className="sealed-file">
            <FileKey2 size={35} />
            <div>
              <strong>{transferName}</strong>
              <span>{t("Recipient encrypted · Proof verified")}</span>
            </div>
            <Tag>{t("SEALED")}</Tag>
          </div>
          <textarea
            aria-label={t("Private transfer file")}
            className="file-textarea"
            readOnly
            value={transferText}
          />
          <div className="share-grid">
            <FileExportButton
              className="button primary"
              file={{ name: transferName, text: transferText }}
            >
              <Download size={17} /> {t("Download file")}
            </FileExportButton>
            <CopyButton text={transferText} label={t("Copy transfer")} />
            <button
              className="button secondary"
              onClick={() => {
                window.location.href = `mailto:?subject=${encodeURIComponent(t("A private SEAL transfer for you"))}&body=${encodeURIComponent(`${t("Open SEAL and choose Receive, then paste this private transfer. Only your SEAL account can claim it. Share this encrypted note only with the intended recipient; it contains transaction references.")}\n\n${transferText}`)}`;
              }}
            >
              <Mail size={17} /> {t("Email draft")}
            </button>
            <button
              className="button secondary"
              onClick={() => {
                if (navigator.share)
                  void navigator
                    .share({
                      title: t(
                        "Private SEAL transfer — share only with the intended recipient",
                      ),
                      text: transferText,
                    })
                    .catch(() => {});
                else
                  void copy(
                    transferText,
                    en(
                      "Copied. Share this private transfer only with the intended recipient.",
                    ),
                  );
              }}
            >
              <Send size={17} /> {t("Share transfer")}
            </button>
          </div>
        </details>
      )}
      <div className="form-callout">
        <ShieldCheck size={20} />
        <p>
          {t(
            "Only the recipient can claim this transfer during the first 7 days. You can reclaim it after 7 days if it remains unclaimed. Lending-backed balances keep earning while pending.",
          )}
        </p>
      </div>
    </div>
  );
}
