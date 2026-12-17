import { parseUnits } from "ethers";
import type { ReactNode } from "react";
import { formatSwapAmount } from "../swap-amount";
import { normalizeAmountInput } from "../math";
import { ArrowRight } from "lucide-react";
import type { TokenSymbol } from "../types";
import { FundsAmountField } from "./FundsEntry";
import { en, say, t } from "../../../shared/i18n/core";
import "./asset-yield.css";

export const yieldActionTitle = (earning: boolean) =>
  earning ? en("Earn with Aave") : en("Stop earning");

export function AssetYieldEntry({
  symbol,
  decimals,
  earn,
  balance,
  amount,
  setAmount,
  max,
  feeFromMax = false,
  hidden,
  children,
  submit,
  submitLabel,
  disabled,
  needsWallet,
}: {
  symbol: TokenSymbol;
  decimals: number;
  earn: boolean;
  balance: bigint;
  amount: string;
  setAmount: (amount: string) => void;
  max: () => void;
  feeFromMax?: boolean;
  hidden: boolean;
  children?: ReactNode;
  submit: () => void;
  submitLabel?: string;
  disabled?: boolean;
  needsWallet?: boolean;
}) {
  const available = formatSwapAmount(balance, decimals, symbol, "down");
  let value = 0n;
  try {
    value = parseUnits(amount, decimals);
  } catch {
    // An incomplete or over-precise amount cannot be submitted.
  }
  const valid = value > 0n && value <= balance;
  return (
    <form
      className="asset-yield-content"
      onSubmit={(event) => {
        event.preventDefault();
        if (!disabled && (needsWallet || valid)) submit();
      }}
    >
      <p className="fine-print">
        {earn
          ? t(
              "Supply {asset} from your private balance to Aave to earn variable yield.",
              { asset: symbol },
            )
          : t(
              "Redeem your Aave position and return the {asset} to your private balance.",
              { asset: symbol },
            )}
      </p>
      <FundsAmountField
        label={t("Amount in {asset}", { asset: symbol })}
        symbol={symbol}
        amount={amount}
        change={(next) => setAmount(normalizeAmountInput(next))}
        balanceLabel={t("Available balance")}
        balance={hidden ? "••••" : `${available} ${symbol}`}
        maximum={balance > 0n ? max : undefined}
      />
      {feeFromMax && (
        <p className="fine-print">{t("Max includes the relay fee.")}</p>
      )}
      {children}
      <button
        type="submit"
        className="button primary full-width"
        disabled={disabled || (!needsWallet && !valid)}
      >
        {say(submitLabel ?? en("Review conversion"))}{" "}
        <ArrowRight size={17} aria-hidden="true" />
      </button>
    </form>
  );
}
