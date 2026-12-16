import { useId, type ReactNode } from "react";
import { ArrowRight, Check, Clock, ShieldCheck } from "lucide-react";
import type { ProofTiming } from "./ProofStatus";
import { CopyButton } from "./CopyButton";
import { TelegramPayment } from "./TelegramPayment";
import { PaymentFileButton } from "./PaymentFileButton";
import { say, t } from "../../../shared/i18n/core";
import "./transaction-success.css";

export function TransactionSuccess({
  title,
  amountLabel,
  amount,
  description,
  proof,
  close,
  explorer,
  details,
  paymentLink,
  paymentFile,
  notice,
  note,
  autoCloseMs = 5000,
}: {
  title?: string;
  amountLabel: string;
  amount: string;
  description: string;
  proof?: ProofTiming;
  close: () => void;
  explorer?: string;
  /** Receipt rows under the amount, such as where the funds went. */
  details?: readonly { label: string; value: ReactNode }[];
  paymentLink?: string;
  /** A file the recipient can open in SEAL, even when there is also a link. */
  paymentFile?: { name: string; text: string };
  /** A warning: something the person must act on. */
  notice?: string;
  /** Good news to add, shown calmly: "Added to a batch…". */
  note?: string;
  /** Closes by itself after this long; hovering or focusing the panel pauses it. 0 keeps it open. */
  autoCloseMs?: number;
}) {
  const paymentLinkId = useId();
  return (
    <section className="transaction-completion" role="status">
      {autoCloseMs > 0 && (
        // The bar's own animation is the timer, so what it shows and when the
        // panel closes can't drift apart.
        <span
          className="transaction-completion-timer"
          aria-hidden="true"
          style={{ animationDuration: `${autoCloseMs}ms` }}
          onAnimationEnd={close}
        />
      )}
      <span className="transaction-completion-icon" aria-hidden="true">
        <Check size={26} />
      </span>
      {title && <h3>{say(title)}</h3>}
      <div className="transaction-completion-receipt">
        <span>{say(amountLabel, "amount")}</span>
        <strong>{amount}</strong>
        <p>{say(description)}</p>
        {details && details.length > 0 && (
          <dl className="transaction-completion-details">
            {details.map(({ label, value }) => (
              <div key={label}>
                <dt>{say(label)}</dt>
                <dd>{typeof value === "string" ? say(value) : value}</dd>
              </div>
            ))}
          </dl>
        )}
      </div>
      {(paymentLink || paymentFile) && (
        <div className="transaction-payment-link">
          {paymentLink ? (
            <>
              <label htmlFor={paymentLinkId}>{t("Payment link")}</label>
              <div>
                <input
                  id={paymentLinkId}
                  readOnly
                  spellCheck={false}
                  value={paymentLink}
                  onFocus={(event) => event.currentTarget.select()}
                />
                <CopyButton text={paymentLink} label={t("Copy link")} />
              </div>
            </>
          ) : (
            <p>
              {t(
                "Send them this payment file. They open it in SEAL under Transfers, with Open a transfer.",
              )}
            </p>
          )}
          {paymentFile && <PaymentFileButton file={paymentFile} />}
          {import.meta.env.VITE_SHELL === "app" && paymentLink && (
            <TelegramPayment link={paymentLink} />
          )}
        </div>
      )}
      {notice && (
        <p className="form-error" role="alert">
          {say(notice)}
        </p>
      )}
      {note && (
        <p className="transaction-completion-note">
          <Clock size={16} aria-hidden="true" /> {say(note)}
        </p>
      )}
      {proof?.status === "complete" && (
        <p className="transaction-completion-proof">
          <ShieldCheck size={16} aria-hidden="true" />{" "}
          {t("Private proof verified · {seconds} s", {
            seconds: (proof.elapsedMs / 1000).toFixed(1),
          })}
        </p>
      )}
      {explorer && (
        <a
          className="text-button"
          href={explorer}
          target="_blank"
          rel="noopener noreferrer"
        >
          {t("View transaction")}
        </a>
      )}
      <button className="button primary" onClick={close}>
        {t("Back to account")} <ArrowRight size={16} aria-hidden="true" />
      </button>
    </section>
  );
}
