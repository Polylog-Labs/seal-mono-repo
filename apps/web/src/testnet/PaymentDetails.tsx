import { t } from "../../../shared/i18n/core";
import type { Payment } from "./api";

export function PaymentDetails({ payment }: { payment: Payment }) {
  const { amount, symbol, aave, expiresAt } = payment;
  return (
    <div className="test-payment-amount">
      <img
        src={"/tokens/" + symbol.toLowerCase() + ".png"}
        alt=""
        width="40"
        height="40"
      />
      <div>
        <strong>
          {aave
            ? t("{amount} {symbol} Aave shares", { amount, symbol })
            : t("{amount} test {symbol}", { amount, symbol })}
        </strong>
        <div>
          {t("Claim by {time}", { time: new Date(expiresAt).toLocaleString() })}
        </div>
      </div>
    </div>
  );
}
