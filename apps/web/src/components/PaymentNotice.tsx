import { createPortal } from "react-dom";
import { t } from "../../../shared/i18n/core";
import { stableCentsText } from "../assets";
import {
  paymentsTitle,
  paymentsDetail,
  type ArrivedPayment,
} from "../payment-arrivals";
import { NotificationDismiss } from "./NotificationDismiss";
import { TokenBadge } from "./TokenBadge";
import { useSwipeDismiss } from "./use-swipe-dismiss";
import "./account-notification.css";

export function PaymentNotice({
  payments,
  openActivity,
  dismiss,
}: {
  payments: readonly ArrivedPayment[];
  openActivity: () => void;
  dismiss: () => void;
}) {
  const swipe = useSwipeDismiss(dismiss);
  if (!payments.length) return null;
  const one = payments.length === 1;
  const symbols = [...new Set(payments.map((payment) => payment.symbol))].slice(
    0,
    3,
  );
  const title = one ? t("Payment received") : paymentsTitle(payments);
  const card = (
    <div className="toast payment-toast" role="status" {...swipe}>
      <button
        type="button"
        className="payment-toast-open"
        aria-label={`${title} · ${t("Activity")}`}
        onClick={openActivity}
      />
      <span className="payment-toast-tokens" aria-hidden="true">
        {symbols.map((symbol) => (
          <TokenBadge key={symbol} symbol={symbol} />
        ))}
      </span>
      <span className="payment-toast-text">
        <span className="payment-toast-title">
          <span className="payment-toast-dot" aria-hidden="true" />
          {title}
        </span>
        {one && (
          <strong className="payment-toast-amount">
            +{stableCentsText(payments[0].amount)}
          </strong>
        )}
        <span>{paymentsDetail(payments)}</span>
      </span>
      <NotificationDismiss dismiss={dismiss} />
    </div>
  );
  // A pull-to-refresh transform on main would also move fixed descendants.
  return typeof document === "undefined"
    ? card
    : createPortal(card, document.body);
}
