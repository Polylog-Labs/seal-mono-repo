import { useEffect, useRef, useState } from "react";
import { t } from "../../../shared/i18n/core";
import {
  expectedPrice,
  mountTradeCalculator,
} from "../../../shared/trade-calculator";
import { BPS, collateralTerms, type MarginMarket } from "./quotes";
import "../../../shared/leverage-calculator.css";

const priceInput = new Intl.NumberFormat("en-US", {
  useGrouping: false,
  maximumSignificantDigits: 8,
});

/** The example has its own direction, amount and leverage. Only seed the
 * prices once per pair, so an oracle refresh cannot overwrite typed values. */
export default function TradeCalculator({
  market,
  short,
}: {
  market: MarginMarket;
  short: boolean;
}) {
  const { base, quote } = market.instrument;
  const root = useRef<HTMLDivElement>(null);
  const [initial] = useState(() => {
    const entry = priceInput.format(
      Number(market.reserves[base].price) /
        Number(market.reserves[quote].price),
    );
    const direction = short ? "short" : "long";
    return {
      direction,
      entry,
      target: expectedPrice(Number(entry), direction),
    };
  });
  const longThreshold =
    Number(collateralTerms(market, "long").threshold) / Number(BPS);
  const shortThreshold =
    Number(collateralTerms(market, "short").threshold) / Number(BPS);
  useEffect(
    () =>
      mountTradeCalculator(root.current, {
        base,
        quote,
        thresholds: { long: longThreshold, short: shortThreshold },
      }),
    [base, quote, longThreshold, shortThreshold],
  );

  function field(name: string, label: string, value: string) {
    return (
      <label
        className={
          "trade-field" + (name === "margin" ? " trade-margin-field" : "")
        }
      >
        <span>{label}</span>
        <span className="trade-input">
          <input
            name={name}
            inputMode="decimal"
            autoComplete="off"
            defaultValue={value}
            aria-describedby="trade-error"
            required
          />
          <span>{quote}</span>
        </span>
      </label>
    );
  }
  return (
    <div className="trade-calculator" data-trade-calculator ref={root}>
      <div className="leverage-calc-grid">
        <form className="trade-form">
          <fieldset className="trade-direction">
            <legend>{t("Position direction")}</legend>
            {(["long", "short"] as const).map((direction) => (
              <label key={direction}>
                <input
                  type="radio"
                  name="direction"
                  value={direction}
                  defaultChecked={initial.direction === direction}
                />
                <span>
                  {direction === "long" ? t("Long ↗") : t("Short ↘")}
                </span>
              </label>
            ))}
          </fieldset>
          <div className="leverage-calc-prices">
            {field("margin", t("Margin value"), "1000")}
            {field("entry", t("Entry price"), initial.entry)}
            {field("target", t("Expected price"), initial.target)}
          </div>
          <div className="trade-leverage">
            <div>
              <label htmlFor="trade-leverage">{t("Leverage")}</label>
              <output htmlFor="trade-leverage" data-leverage-value />
            </div>
            <input
              id="trade-leverage"
              name="leverage"
              type="range"
              min="1"
              max="5"
              step="0.1"
              defaultValue="2"
            />
            <div
              className="trade-leverage-ticks"
              role="group"
              aria-label={t("Set leverage")}
            >
              {[1, 1.5, 2, 2.5, 3, 3.5, 4, 5].map((step) => (
                <button type="button" key={step} data-leverage={step}>
                  {step}×
                </button>
              ))}
            </div>
          </div>
          <p id="trade-error" className="trade-error" role="status" hidden />
        </form>
        <div className="leverage-calc-results">
          <div className="trade-forecast" aria-live="polite" aria-atomic="true">
            <p className="leverage-calc-forecast-label">
              {t("Estimated P&L at your expected price")}
            </p>
            <div className="leverage-calc-forecast-value">
              <output className="leverage-calc-pnl" data-trade-pnl />
              <span className="leverage-calc-return" data-trade-return />
            </div>
            <p className="trade-liquidation-notice" data-trade-notice hidden />
          </div>
          <dl className="trade-position-summary">
            <div>
              <dt>{t("Position value at entry")}</dt>
              <dd data-trade-notional />
            </div>
            <div>
              <dt>{t("Est. liquidation price")}</dt>
              <dd data-trade-liquidation />
            </div>
          </dl>
          <svg
            className="trade-chart"
            data-trade-chart
            viewBox="0 0 340 190"
            role="img"
            aria-labelledby="trade-chart-title"
            aria-describedby="trade-chart-description"
          >
            <title id="trade-chart-title">
              {t("Profit and loss by {symbol} price", { symbol: base })}
            </title>
            <desc id="trade-chart-description" />
            <defs>
              <linearGradient
                id="trade-pnl-colors"
                gradientUnits="userSpaceOnUse"
                x1="0"
                x2="0"
                y1="-1"
                y2="1"
              >
                <stop stopColor="var(--trade-profit)" />
                <stop offset="1" stopColor="var(--trade-loss)" />
              </linearGradient>
            </defs>
          </svg>
          <div className="trade-chart-legend" aria-hidden="true">
            <span className="entry">{t("Entry")}</span>
            <span className="target">{t("Expected")}</span>
            <span className="liquidation">{t("Liquidation")}</span>
            <span>{t("{base} price ({quote}) →", { base, quote })}</span>
          </div>
        </div>
      </div>
      <p className="trade-calculator-note">
        {t("Illustrative estimates exclude fees, interest and slippage.")}
      </p>
    </div>
  );
}
