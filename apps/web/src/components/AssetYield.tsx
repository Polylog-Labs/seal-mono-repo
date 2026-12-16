import { parseUnits } from "ethers";
import type { ReactNode } from "react";
import { formatSwapAmount } from "../swap-amount";
import { normalizeAmountInput } from "../math";
import { blendedAssetApy } from "../asset-yield";
import { ArrowRight, ArrowUpFromLine, Send, Wallet } from "lucide-react";
import type { TokenSymbol } from "../types";
import { TokenBadge } from "./TokenBadge";
import { FundsAmountField } from "./FundsEntry";
import { Modal } from "./Modal";
import { en, say, t } from "../../../shared/i18n/core";
import "./asset-yield.css";

export const yieldActionTitle = (earning: boolean) =>
  earning ? en("Earn with Aave") : en("Stop earning");

export function AssetYieldDialog({
  symbol,
  decimals,
  idle,
  earning,
  aaveRate,
  aaveApy,
  hidden,
  close,
  deposit,
  withdraw,
  send,
  convert,
}: {
  symbol: TokenSymbol;
  decimals: number;
  idle: bigint;
  earning: bigint;
  aaveRate: string;
  aaveApy?: number;
  hidden: boolean;
  close: () => void;
  deposit: () => void;
  /** Withdraw this asset to a wallet. */
  withdraw: () => void;
  send: () => void;
  convert: (earn: boolean) => void;
}) {
  const balance = (amount: bigint) =>
    hidden
      ? "••••"
      : `${formatSwapAmount(amount, decimals, symbol, "down")} ${symbol}`;
  const total = idle + earning;
  const netApy = blendedAssetApy(total, earning, aaveApy);
  return (
    <Modal
      compact
      stable={false}
      fitContent
      title={symbol}
      close={close}
      className="asset-yield-dialog"
    >
      <div className="asset-yield-summary">
        <div className="asset-yield-totals">
          <div>
            <span>{t("Private balance")}</span>
            <strong>{balance(total)}</strong>
          </div>
          <div>
            <span>{t("Net APY")}</span>
            <strong
              className={
                netApy && netApy > 0 ? "asset-yield-positive" : undefined
              }
            >
              {netApy === undefined ? "—" : `${(netApy * 100).toFixed(2)}%`}
            </strong>
          </div>
        </div>
        <div className="asset-yield-positions">
          <div className="asset-yield-position">
            <TokenBadge symbol={symbol} />
            <div>
              <strong>{t("Idle balance")}</strong>
              <span>{t("0.00% APY")}</span>
            </div>
            <strong>{balance(idle)}</strong>
          </div>
          <div className="asset-yield-position">
            <span className="aave-mark" aria-hidden="true">
              a
            </span>
            <div>
              <strong>{t("Earning through Aave")}</strong>
              <span>{say(aaveRate)}</span>
            </div>
            <strong>{balance(earning)}</strong>
          </div>
        </div>
        <div className="asset-yield-actions">
          <button
            type="button"
            className="button secondary"
            disabled={idle === 0n}
            onClick={() => convert(true)}
          >
            {say(yieldActionTitle(true))}
          </button>
          <button
            type="button"
            className="button secondary"
            disabled={earning === 0n}
            onClick={() => convert(false)}
          >
            {say(yieldActionTitle(false))}
          </button>
          <button type="button" className="button secondary" onClick={deposit}>
            <Wallet size={17} aria-hidden="true" />
            {t("Deposit")}
          </button>
          <button
            type="button"
            className="button secondary"
            disabled={total === 0n}
            onClick={withdraw}
          >
            <ArrowUpFromLine size={17} aria-hidden="true" />
            {t("Withdraw")}
          </button>
          <button
            type="button"
            className="button primary"
            disabled={total === 0n}
            onClick={send}
          >
            <Send size={17} aria-hidden="true" />
            {t("Send")}
          </button>
        </div>
      </div>
    </Modal>
  );
}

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
