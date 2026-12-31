import { normalizeAmountInput } from "../math";
import { useId, type ReactNode } from "react";
import { ArrowDown, LockKeyhole, RefreshCw } from "lucide-react";
import type { TokenSymbol } from "../types";
import { TokenSelect } from "./TokenSelect";
import { FinancialValue } from "./FinancialValue";
import { ASSETS } from "../assets";
import { TradeUsd } from "./TradeUsd";
import { assetSymbol } from "../swap-asset";
import { formatSwapAmount } from "../swap-amount";
import { tokenPickerList } from "../token-picker";
import * as utils from "ethers";
import { say, t } from "../../../shared/i18n/core";

/** A balance as given ("1,234.5" or "1,234.5 USDC"), in tokens. */
const balanceNumber = (value: string | undefined) =>
  value === undefined ? 0 : Number(value.replaceAll(",", "").split(" ")[0]);

function displayBalance(value: string | undefined, symbol: TokenSymbol) {
  if (value === undefined) return undefined;
  try {
    return formatSwapAmount(
      utils.parseUnits(
        value.replaceAll(",", "").split(" ")[0],
        ASSETS[symbol].decimals,
      ),
      ASSETS[symbol].decimals,
      symbol,
      "down",
    );
  } catch {
    return value;
  }
}

/** The same token cards and controls for live execution and the sandbox. */
export function SwapAmountCards<T extends string = TokenSymbol>({
  network,
  source,
  destination,
  sources,
  destinations,
  searchOnly,
  amount,
  amountLabel = t("Swap amount"),
  amountError,
  onAmount,
  onSource,
  onDestination,
  onReverse,
  onMax,
  balance,
  balanceFrom,
  visibility,
  from,
  held,
  balanceLoading = false,
  balances,
  prices,
  output,
  onOutputAmount,
  outputLoading = false,
  outputNote,
  inputUsd,
  outputUsd,
  totalDebit,
  sellNote,
  disabled = false,
}: {
  network: string;
  source: T;
  destination: T;
  sources: readonly T[];
  destinations: readonly T[];
  searchOnly?: T;
  amount: string;
  amountLabel?: string;
  amountError?: string;
  onAmount: (value: string) => void;
  onSource: (value: T) => void;
  onDestination: (value: T) => void;
  onReverse: () => void;
  onMax?: () => void;
  balance?: string;
  /** The position the balance is in ("Aave", "Idle"), named beside it. */
  balanceFrom?: string;
  /** At the end of the Sell label's row: how the order is priced and filled. */
  visibility?: ReactNode;
  /** Under the Sell label: which of the token's positions the sale spends. */
  from?: ReactNode;
  /** Part of the source balance held by open orders, shown beside it. */
  held?: string;
  balanceLoading?: boolean;
  balances?: Partial<Record<T, string>>;
  /** Dollars per token, by symbol: the pickers list the tokens held by value. */
  prices?: Partial<Record<TokenSymbol, { usd: number }>>;
  output?: string;
  onOutputAmount?: (value: string) => void;
  outputLoading?: boolean;
  outputNote?: ReactNode;
  inputUsd?: number;
  outputUsd?: number;
  totalDebit?: string;
  /** A quiet line under the sell amount, such as how many private proofs it needs. */
  sellNote?: ReactNode;
  disabled?: boolean;
}) {
  const buyAmountId = useId();
  const errorId = useId();
  const displayedOutput =
    output ?? (!amount || /^0*(\.0*)?$/.test(amount) ? "0" : undefined);
  /**
   * Each picker as the Transfers card's (token-picker.ts): the tokens held by value, with what
   * each can use, then every other token under "All tokens". Without balances, the list as given.
   */
  const picker = (tokens: readonly T[]) =>
    balances
      ? tokenPickerList(tokens, {
          held: (key) => balanceNumber(balances[key]),
          usd: (key) => prices?.[assetSymbol(key)]?.usd,
          symbol: assetSymbol,
          all: true,
        })
      : { options: tokens, balances: undefined, restFrom: undefined };
  const sourceList = picker(sources);
  const destinationList = picker(destinations);
  return (
    <div className="swap-amount-cards">
      <div className="swap-amount-card">
        {visibility || from ? (
          <div className="swap-card-head">
            <span
              className="swap-card-label"
              title={t("Pay on {network}", { network: say(network) })}
            >
              {t("Sell")}
            </span>
            {visibility}
            {from}
          </div>
        ) : (
          <span
            className="swap-card-label"
            title={t("Pay on {network}", { network: say(network) })}
          >
            {t("Sell")}
          </span>
        )}
        <div className="swap-amount-line">
          <input
            className="swap-amount-input"
            aria-label={amountLabel}
            aria-invalid={amountError ? true : undefined}
            aria-describedby={amountError ? errorId : undefined}
            inputMode="decimal"
            autoComplete="off"
            spellCheck={false}
            placeholder="0"
            value={amount}
            onChange={(event) =>
              onAmount(normalizeAmountInput(event.target.value))
            }
            disabled={disabled}
          />
          <TokenSelect
            network={network}
            label={t("Swap from")}
            value={source}
            options={sourceList.options}
            searchOnly={searchOnly}
            restFrom={sourceList.restFrom}
            onChange={onSource}
            disabled={disabled}
            balances={sourceList.balances}
          />
        </div>
        <div className="swap-card-foot">
          <span className="swap-usd">
            <TradeUsd value={inputUsd} />
          </span>
          <div className="swap-balance-actions">
            <span className="swap-balance" title={balance}>
              {t("Balance:")}{" "}
              <FinancialValue
                loading={balanceLoading}
                available={balance !== undefined}
              >
                {displayBalance(balance, assetSymbol(source))}
              </FinancialValue>
              {balanceFrom && balance !== undefined && ` · ${say(balanceFrom)}`}
              {held && (
                <small className="swap-held">
                  {" "}
                  {t("· {held} in orders", { held })}
                </small>
              )}
            </span>
            {onMax && (
              <button
                type="button"
                className="swap-half"
                disabled={disabled || balanceLoading}
                onClick={onMax}
              >
                {t("MAX")}
              </button>
            )}
          </div>
        </div>
        {amountError && (
          <p className="form-error" id={errorId} role="alert">
            {say(amountError)}
          </p>
        )}
        {sellNote && <div className="swap-sell-note">{sellNote}</div>}
        {totalDebit && (
          <div className="swap-total-debit">
            <span>{t("From (incl. fees)")}</span>
            <strong>{totalDebit}</strong>
          </div>
        )}
      </div>
      <button
        type="button"
        className="swap-reverse"
        aria-label={t("Reverse swap direction")}
        disabled={disabled}
        onClick={onReverse}
      >
        <ArrowDown size={20} aria-hidden="true" />
      </button>
      <div className="swap-amount-card swap-output-card">
        {onOutputAmount ? (
          <label className="swap-card-label" htmlFor={buyAmountId}>
            {t("Buy")}
          </label>
        ) : (
          <span
            className="swap-card-label"
            title={t("Receive on {network}", { network: say(network) })}
          >
            {t("Buy")}
          </span>
        )}
        <div className="swap-amount-line">
          {onOutputAmount ? (
            <input
              className="swap-amount-input"
              id={buyAmountId}
              aria-label={t("Buy amount (minimum receive)")}
              inputMode="decimal"
              autoComplete="off"
              placeholder="0"
              value={output ?? ""}
              disabled={disabled}
              onChange={(event) =>
                onOutputAmount(normalizeAmountInput(event.target.value))
              }
            />
          ) : (
            <output
              className="swap-output-value"
              aria-label={t("Estimated swap output")}
              title={displayedOutput}
              aria-live="polite"
            >
              <FinancialValue
                loading={outputLoading}
                available={displayedOutput !== undefined}
              >
                {displayedOutput}
              </FinancialValue>
            </output>
          )}
          <TokenSelect
            network={network}
            label={t("Swap to")}
            value={destination}
            options={destinationList.options}
            searchOnly={searchOnly}
            restFrom={destinationList.restFrom}
            onChange={onDestination}
            disabled={disabled}
            balances={destinationList.balances}
          />
        </div>
        <div className="swap-card-foot">
          <span className="swap-usd">
            <TradeUsd value={outputUsd} sold={inputUsd} />
          </span>
          {outputNote && <span className="swap-output-note">{outputNote}</span>}
        </div>
      </div>
    </div>
  );
}

export function SwapQuoteRefresh({
  seconds,
  refreshing,
  disabled,
  refresh,
}: {
  seconds: number;
  refreshing: boolean;
  disabled: boolean;
  refresh: () => void;
}) {
  return (
    <button
      type="button"
      className="swap-quote-clock"
      aria-label={t("Refresh quote")}
      title={t("Quotes update automatically every 30 seconds")}
      disabled={disabled}
      onClick={refresh}
    >
      {refreshing ? (
        <RefreshCw size={18} className="swap-loading-icon" />
      ) : (
        <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
          <circle className="swap-clock-track" cx="12" cy="12" r="9" />
          <circle
            className="swap-clock-progress"
            cx="12"
            cy="12"
            r="9"
            pathLength="30"
            strokeDasharray={`${seconds} 30`}
          />
        </svg>
      )}
      {/* A fixed slot: the countdown's width never changes, so nothing beside it moves. */}
      <span className="swap-refresh-time">
        {refreshing ? "…" : `${seconds}s`}
      </span>
    </button>
  );
}

export { SwapDetail } from "./SwapDetail";

export function SwapPrivacyNote() {
  return (
    <div className="swap-privacy-note">
      <span>
        <LockKeyhole size={14} aria-hidden="true" />{" "}
        {t("Output returns to your private balance")}
      </span>
    </div>
  );
}
