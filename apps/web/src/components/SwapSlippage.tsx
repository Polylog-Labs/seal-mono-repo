import { normalizeAmountInput } from "../math";
import { useId } from "react";
import type { V3Quote } from "../quote";
import { parseSlippageBps, SLIPPAGE_PRESETS } from "../slippage";
import { FinancialValue } from "./FinancialValue";
import { SwapDetail } from "./SwapForm";
import { t } from "../../../shared/i18n/core";

export function SlippageSettings({
  value,
  onChange,
  disabled = false,
}: {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  const id = useId();
  const bps = parseSlippageBps(value);
  return (
    <fieldset className="slippage-choice" disabled={disabled}>
      <legend>{t("Maximum slippage")}</legend>
      <div className="slippage-inputs">
        <div
          className="segmented-control"
          role="group"
          aria-label={t("Maximum slippage presets")}
        >
          {SLIPPAGE_PRESETS.map((preset) => (
            <button
              type="button"
              key={preset}
              aria-pressed={bps === parseSlippageBps(preset)}
              onClick={() => onChange(preset)}
            >
              {preset}%
            </button>
          ))}
        </div>
        <label className="slippage-custom">
          <span className="visually-hidden">
            {t("Custom maximum slippage (%)")}
          </span>
          <input
            aria-label={t("Custom maximum slippage (%)")}
            value={value}
            inputMode="decimal"
            autoComplete="off"
            maxLength={5}
            aria-invalid={bps === undefined}
            aria-describedby={id}
            onChange={(event) =>
              onChange(normalizeAmountInput(event.target.value))
            }
          />
          <span aria-hidden="true">%</span>
        </label>
      </div>
      <p id={id} className={bps === undefined ? "form-error" : "fine-print"}>
        {bps === undefined
          ? t("Enter 0–99.99%, with at most two decimal places.")
          : bps >= 500
            ? t("High slippage allows a substantially worse execution price.")
            : bps === 0
              ? t(
                  "With 0% slippage, any decrease in output will reject the swap.",
                )
              : t(
                  "The swap is rejected if the output falls below your minimum received.",
                )}
      </p>
    </fieldset>
  );
}

export function SwapSlippageDetails({
  quote,
  loading,
  format,
  priceImpactLabel = t("Estimated price impact"),
  slippageBps,
  emphasizeMinimum = false,
}: {
  quote?: Pick<V3Quote, "slippageBps" | "minAssetsOut" | "priceImpactBps">;
  loading: boolean;
  format: (amount: bigint) => string;
  priceImpactLabel?: string;
  slippageBps?: number;
  emphasizeMinimum?: boolean;
}) {
  return (
    <>
      <SwapDetail label={priceImpactLabel}>
        <FinancialValue loading={loading} available={Boolean(quote)}>
          {quote &&
            (quote.priceImpactBps === 0n
              ? "<0.01%"
              : `${Number(quote.priceImpactBps) / 100}%`)}
        </FinancialValue>
      </SwapDetail>
      <SwapDetail label={t("Maximum slippage")}>
        {slippageBps !== undefined
          ? `${slippageBps / 100}%`
          : quote
            ? `${quote.slippageBps / 100}%`
            : "—"}
      </SwapDetail>
      <SwapDetail label={t("Minimum received")} emphasis={emphasizeMinimum}>
        <FinancialValue loading={loading} available={Boolean(quote)}>
          {quote && format(quote.minAssetsOut)}
        </FinancialValue>
      </SwapDetail>
    </>
  );
}
