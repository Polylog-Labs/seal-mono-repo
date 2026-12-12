import { normalizeAmountInput } from "../math";
import { useId, type ReactNode } from "react";
import type { TokenSymbol } from "../types";
import { ModalPanels } from "./ModalPanels";
import { TokenSelect } from "./TokenSelect";
import { en, say, t } from "../../../shared/i18n/core";

export function FundsEntryFields({
  symbol,
  symbols,
  network,
  select,
  selectLabel = en("Choose asset"),
  balances,
  disabled,
  ...amountField
}: {
  symbol: TokenSymbol;
  symbols: TokenSymbol[];
  network: string;
  select: (symbol: TokenSymbol) => void;
  selectLabel?: string;
  balances?: Partial<Record<TokenSymbol, string>>;
} & Omit<FundsAmountProps, "symbol">) {
  return (
    <>
      <div className="transaction-asset-picker">
        <span className="form-label">
          {t("Asset")} <span className="network-badge">{say(network)}</span>
        </span>
        <TokenSelect
          label={say(selectLabel)}
          value={symbol}
          options={symbols}
          network={network}
          balances={balances}
          onChange={select}
          disabled={disabled}
        />
      </div>
      <FundsAmountField symbol={symbol} disabled={disabled} {...amountField} />
    </>
  );
}

type FundsAmountProps = {
  symbol: TokenSymbol;
  amount: string;
  change: (amount: string) => void;
  label: string;
  amountId?: string;
  maximum?: () => void;
  balance?: string;
  balanceLabel?: string;
  disabled?: boolean;
  dollar?: boolean;
};

/** The funds panel's amount: a large input with the symbol and MAX, and what's available under it. */
export function FundsAmountField({
  symbol,
  amount,
  change,
  label,
  amountId,
  maximum,
  balance,
  balanceLabel,
  disabled,
  dollar,
}: FundsAmountProps) {
  const id = useId();
  return (
    <div className="funds-amount-field">
      <label className="form-label" htmlFor={amountId ?? id}>
        {say(label)}
      </label>
      <div className="amount-input">
        {dollar && <span>$</span>}
        <input
          id={amountId ?? id}
          inputMode="decimal"
          autoComplete="off"
          placeholder="0.00"
          value={amount}
          onChange={(e) => change(normalizeAmountInput(e.target.value))}
          disabled={disabled}
        />
        <span>{symbol}</span>
        {maximum && (
          <button
            className="max-button"
            type="button"
            onClick={maximum}
            disabled={disabled}
          >
            {t("MAX")}
          </button>
        )}
      </div>
      {balanceLabel && (
        <div className="available-line">
          <span>{say(balanceLabel)}</span>
          <strong>{say(balance ?? "—")}</strong>
        </div>
      )}
    </div>
  );
}

export function FundsEntry({
  details,
  summary,
  actions,
  submit,
  className = "",
  stepped = true,
}: {
  details: ReactNode;
  summary: ReactNode;
  actions: ReactNode;
  submit: () => void;
  className?: string;
  stepped?: boolean;
}) {
  const panel = (
    <>
      <section className="action-fields">{details}</section>
      <aside className="action-review" aria-label={t("Transaction review")}>
        {summary}
      </aside>
    </>
  );
  return (
    <form
      className={`transaction-form action-review-form ${className}`}
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      {stepped ? (
        <ModalPanels className="transaction-body">{panel}</ModalPanels>
      ) : (
        <div className="transaction-body">{panel}</div>
      )}
      <div className="action-feedback">{actions}</div>
    </form>
  );
}
