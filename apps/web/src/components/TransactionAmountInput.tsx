import { TokenBadge } from "./TokenBadge";
import { normalizeAmountInput } from "../math";
import { tokenAmountValidation } from "../transfer-validation";
import type { TokenConfig } from "../types";
import { say, t } from "../../../shared/i18n/core";

export function TransactionAmountInput({
  token,
  amount,
  change,
  label,
  busy,
  max,
  maxReady,
}: {
  token: TokenConfig;
  amount: string;
  change: (amount: string) => void;
  label: string;
  busy: boolean;
  max: () => void;
  maxReady: boolean;
}) {
  const validation = tokenAmountValidation(
    amount,
    token.decimals,
    token.symbol,
  );
  const invalid = Boolean(amount && validation.value === undefined);
  return (
    <>
      <label className="form-label" htmlFor="amount">
        {label}
      </label>
      <div className="amount-input">
        <TokenBadge symbol={token.symbol} small />
        <input
          id="amount"
          aria-label={t("Amount")}
          aria-invalid={invalid}
          aria-describedby={invalid ? "amount-validation" : undefined}
          placeholder="0.00"
          inputMode="decimal"
          autoComplete="off"
          value={amount}
          disabled={busy}
          onChange={(e) => change(normalizeAmountInput(e.target.value))}
        />
        <span>{token.symbol}</span>
        <button
          type="button"
          className="max-button"
          disabled={busy || !maxReady}
          onClick={max}
        >
          {t("MAX")}
        </button>
      </div>
      {invalid && (
        <p id="amount-validation" className="form-error" role="alert">
          {validation.error && say(validation.error)}
        </p>
      )}
    </>
  );
}
