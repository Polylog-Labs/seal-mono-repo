import type { ReactNode } from "react";
import { appShell } from "../../platform/shell";
import { Download, Share, FileKey2 } from "lucide-react";
import type { TokenSymbol } from "../../types";
import { TokenBadge } from "../TokenBadge";
import { TransferId } from "../TransferId";
import { SealAddressChip } from "../SealAddressChip";
import { say, t } from "../../../../shared/i18n/core";
import "../shield/shield.css";
import "./transfers.css";

export interface SentPaymentRow {
  commitment: bigint;
  /** "Payment 1": its place among this account's sent payments. */
  number: number;
  /** Unknown until its details are read back: only its encrypted file holds the asset. */
  symbol?: TokenSymbol;
  /** Formatted amount, a mask while balances are hidden, or nothing when unknown. */
  amount?: string;
  /** The recipient, when this device knows them. */
  recipient?: { address: string; name: string };
  status: string;
  tone: "soon" | "wait" | "done";
  /** Copies the payment's link, for the recipient to open: absent until it is confirmed. */
  copyLink?: ReactNode;
  /** Saves the payment's file; undefined until it is confirmed. */
  onDownload?: () => void;
  /** Takes back a payment its recipient never claimed, once the window has passed. */
  onReclaim?: () => void;
}

/**
 * Sent payments still waiting for their recipient. The relayer delivers each one; when it can't,
 * the sender passes it on by hand, as a link or as its file.
 */
export function SentPaymentsTable({
  rows,
  note,
  disabled = false,
}: {
  rows: readonly SentPaymentRow[];
  note?: ReactNode;
  disabled?: boolean;
}) {
  const FileIcon = appShell ? Share : Download;
  return (
    <section
      className="panel activity-panel sent-payments"
      aria-label={t("Sent payments")}
    >
      <div className="panel-heading">
        <h2>{t("Sent payments")}</h2>
      </div>
      {note && <p className="sent-payments-note">{note}</p>}
      <table>
        <thead>
          <tr>
            <th scope="col">{t("Payment")}</th>
            <th scope="col">{t("To")}</th>
            <th scope="col">{t("Status")}</th>
            <th scope="col">{t("Transfer ID")}</th>
            <th scope="col">
              <span className="visually-hidden">{t("Actions")}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const label = t("Payment {number}", { number: row.number });
            return (
              <tr key={row.commitment.toString()}>
                <th scope="row">
                  <span className="sent-payment-name">
                    {row.symbol ? (
                      <TokenBadge symbol={row.symbol} />
                    ) : (
                      <span className="transfer-file-icon" aria-hidden="true">
                        <FileKey2 size={18} />
                      </span>
                    )}
                    <span>
                      <strong>{row.amount ?? label}</strong>
                      {row.amount && <small>{label}</small>}
                    </span>
                  </span>
                </th>
                <td data-label={t("To")}>
                  {row.recipient ? (
                    <SealAddressChip
                      address={row.recipient.address}
                      name={row.recipient.name}
                      size={20}
                    />
                  ) : (
                    <small>{t("A SEAL address")}</small>
                  )}
                </td>
                <td data-label={t("Status")}>
                  <span className={`transfer-status is-${row.tone}`}>
                    {say(row.status)}
                  </span>
                </td>
                <td data-label={t("Transfer ID")}>
                  <TransferId commitment={row.commitment} />
                </td>
                <td className="sent-payment-actions">
                  {row.onReclaim && (
                    <button
                      type="button"
                      className="button primary small-button"
                      disabled={disabled}
                      onClick={row.onReclaim}
                    >
                      {t("Reclaim")}
                    </button>
                  )}
                  {row.copyLink}
                  <button
                    type="button"
                    className="button secondary small-button"
                    disabled={disabled || !row.onDownload}
                    onClick={row.onDownload}
                  >
                    <FileIcon size={16} aria-hidden="true" />
                    {/* The name keeps the visible words, so voice control finds the button. */}
                    {appShell ? t("Share payment file") : t("Download file")}
                    <span className="visually-hidden">{label}</span>
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}
