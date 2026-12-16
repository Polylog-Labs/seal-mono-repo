import { Check } from "lucide-react";
import { CloseLabel } from "./CloseLabel";

import { stableCentsText } from "../assets";
import type { ArrivedPayment } from "../payment-arrivals";
import { SealMascot } from "../SealMascot";
import { plural, say, t } from "../../../shared/i18n/core";
import { TokenBadge } from "./TokenBadge";
import "./account-notification.css";

export function AccountNotification({
  message,
  detail,
  payments,
  celebration,
  dismiss,
}: {
  message: string;
  /** A line after the message, in plain type. */
  detail?: string;
  /** The payments it announces: shown as a card, with their tokens and what came in. */
  payments?: readonly Pick<ArrivedPayment, "symbol" | "amount">[];
  celebration?: number;
  dismiss: () => void;
}) {
  const close = (
    <button
      className="icon-button"
      onClick={dismiss}
      aria-label={t("Dismiss notification")}
    >
      <CloseLabel size={15} dismiss />
    </button>
  );
  if (payments?.length) {
    const one = payments.length === 1;
    // Each token once, up to three.
    const symbols = [...new Set(payments.map((p) => p.symbol))].slice(0, 3);
    return (
      <div className="toast payment-toast" role="status">
        <span className="payment-toast-tokens" aria-hidden="true">
          {symbols.map((symbol) => (
            <TokenBadge key={symbol} symbol={symbol} />
          ))}
        </span>
        <span className="payment-toast-text">
          <span className="payment-toast-title">
            <span className="payment-toast-dot" aria-hidden="true" />
            {one
              ? t("Payment received")
              : plural(
                  payments.length,
                  "# payment received",
                  "# payments received",
                )}
          </span>
          {one && (
            <strong className="payment-toast-amount">
              +{stableCentsText(payments[0].amount)}
            </strong>
          )}
          {detail && <span>{say(detail)}</span>}
        </span>
        {close}
      </div>
    );
  }
  return (
    <div className="toast" role="status">
      {celebration ? (
        <SealMascot celebration={celebration} className="toast-seal" />
      ) : (
        <Check size={18} />
      )}
      {detail ? (
        <span className="toast-text">
          <strong>{say(message)}</strong> {say(detail)}
        </span>
      ) : (
        say(message)
      )}
      {close}
    </div>
  );
}
