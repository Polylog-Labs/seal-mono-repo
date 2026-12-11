import { formatUnits, parseUnits } from "ethers";
import type { PoolPosition } from "../types";
import { ArrowRight } from "lucide-react";
import type { TokenSymbol } from "../types";
import { normalizeAmountInput } from "../math";
import { formatSwapAmount } from "../swap-amount";
import { FundsEntryFields } from "./FundsEntry";
import { PositionModePicker } from "./PositionModePicker";
import { SubmissionChoice, type SubmissionMethod } from "./SubmissionChoice";
import { RelayerDownNotice } from "./RelayerDownNotice";
import { SwapDetail } from "./SwapDetail";
import { say, t } from "../../../shared/i18n/core";
import "./position-workspace.css";

const positionLabel = (p: PoolPosition) =>
  p.mode === "idle"
    ? t("{symbol} · Idle", { symbol: p.symbol })
    : `${p.symbol} · Aave`;

/**
 * Moves a position between idle and Aave, in the funds panel's fields: the
 * asset, an amount in position shares, which position it leaves, and who
 * submits. The receiving position is the asset's other one.
 */
export function PositionConversionEntry({
  positions,
  source,
  destination,
  choose,
  network,
  amount,
  setAmount,
  shares,
  shareDecimals,
  hidden,
  busy,
  submissionMethod,
  chooseSubmission,
  relayConfigured,
  canSubmit,
  needsWallet,
  submit,
  demo = false,
}: {
  positions: PoolPosition[];
  source: PoolPosition;
  destination?: PoolPosition;
  /** A new source position; the caller picks its destination. */
  choose: (position: PoolPosition) => void;
  network: string;
  amount: string;
  setAmount: (value: string) => void;
  /** The source position's shares, once the balance is known. */
  shares?: bigint;
  shareDecimals: number;
  hidden: boolean;
  busy: boolean;
  submissionMethod: SubmissionMethod;
  chooseSubmission: (method: SubmissionMethod) => void;
  relayConfigured: boolean;
  canSubmit: boolean;
  needsWallet: boolean;
  submit: () => void;
  /** The sandbox's: its submission choice says it moves no funds. */
  demo?: boolean;
}) {
  let value = 0n;
  try {
    value = parseUnits(amount, shareDecimals);
  } catch {
    /* An incomplete decimal cannot be submitted. */
  }
  const earn = source.mode === "idle";
  return (
    <form
      className="position-conversion"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy && canSubmit && (needsWallet || value > 0n)) submit();
      }}
    >
      <FundsEntryFields
        label={t("Amount in position shares")}
        selectLabel={t("Select asset")}
        symbol={source.symbol as TokenSymbol}
        symbols={[...new Set(positions.map((p) => p.symbol as TokenSymbol))]}
        network={network}
        amount={amount}
        change={(next) => setAmount(normalizeAmountInput(next))}
        balanceLabel={t("Available shares")}
        balance={
          shares === undefined
            ? undefined
            : hidden
              ? "••••"
              : formatSwapAmount(
                  shares,
                  shareDecimals,
                  `${source.symbol} shares`,
                  "down",
                )
        }
        maximum={
          shares
            ? () => setAmount(formatUnits(shares, shareDecimals))
            : undefined
        }
        disabled={busy}
        select={(symbol) =>
          choose(
            positions.find(
              (p) => p.symbol === symbol && p.mode === source.mode,
            ) ?? positions.find((p) => p.symbol === symbol)!,
          )
        }
      />
      <PositionModePicker
        label={t("From position")}
        positions={positions}
        selected={source}
        disabled={busy}
        onChange={choose}
      />
      {relayConfigured && needsWallet && !demo && <RelayerDownNotice />}
      <SubmissionChoice
        value={submissionMethod}
        onChange={chooseSubmission}
        relayAvailable={relayConfigured}
        operation="convert"
        disabled={busy}
        autoDisabled
        demo={demo}
      />
      <div className="relay-quote">
        <div className="relay-quote-heading">
          <strong>{t("Conversion")}</strong>
          <span className="tag">{say(network)}</span>
        </div>
        <dl className="swap-summary">
          <SwapDetail label={t("Receive position")}>
            {destination ? positionLabel(destination) : "—"}
          </SwapDetail>
          {submissionMethod === "wallet" ? (
            <SwapDetail label={t("Gas")}>
              {t("Estimated by your wallet")}
            </SwapDetail>
          ) : (
            <SwapDetail label={t("Relay fee")}>
              {t("Quoted at review")}
            </SwapDetail>
          )}
        </dl>
        <p className="fine-print">
          {earn
            ? t(
                "Supply {symbol} from your private balance to Aave to earn variable yield.",
                { symbol: source.symbol },
              )
            : t(
                "Redeem your Aave position and return the {symbol} to your private balance.",
                { symbol: source.symbol },
              )}
        </p>
      </div>
      <button
        className="button primary full-width"
        disabled={busy || !canSubmit || (!needsWallet && value <= 0n)}
      >
        {needsWallet ? t("Connect wallet") : t("Review conversion")}{" "}
        <ArrowRight size={17} aria-hidden="true" />
      </button>
    </form>
  );
}
