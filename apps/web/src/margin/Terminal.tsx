import { useState, type ReactNode } from "react";
import { ArrowLeftRight, Calculator, RefreshCw } from "lucide-react";
import { t } from "../../../shared/i18n/core";
import {
  marginPair,
  type Instrument,
  type MarginSide,
} from "../../../shared/margin-markets";
import { TokenSelect } from "../components/TokenSelect";
import { formatBookNumber } from "../components/trade/order-book";
import TradeCalculator from "./TradeCalculator";
import { pct, priceText, Row, healthText, amount } from "./Details";
import { PriceChart } from "./PriceChart";
import {
  collateralTerms,
  openProblem,
  RAY,
  risk,
  type Exposure,
  type MarginMarket,
} from "./quotes";
import "./terminal.css";

export function TradeDetails({
  market,
  side,
  exposure,
  closingFee,
}: {
  market: MarginMarket;
  side: MarginSide;
  exposure?: Exposure;
  closingFee?: bigint;
}) {
  const pair = marginPair(market.network, side, market.instrument);
  const { health, liquidation } = risk(
    market,
    side,
    exposure?.collateral ?? 0n,
    exposure?.debt ?? 0n,
  );
  return (
    <dl className="mt-details">
      <Row label={t("Collateral")}>
        {exposure ? amount(market, exposure.collateral, pair.collateral) : "—"}
      </Row>
      <Row label={t("Debt")}>
        {exposure ? amount(market, exposure.debt, pair.debt, "up") : "—"}
      </Row>
      <Row label={t("Est. liquidation price")}>
        {liquidation ? priceText(pair.quote, liquidation) : "—"}
      </Row>
      <Row label={t("Health factor")}>
        <span
          className={
            !health ? "" : health >= 15n * 10n ** 17n ? "mt-up" : "mt-warn"
          }
        >
          {healthText(health)}
        </span>
      </Row>
      <Row label={t("Current closing fee")}>
        {closingFee !== undefined ? pct(Number(closingFee) / 10000) : "—"}
      </Row>
    </dl>
  );
}

export function Terminal({
  market,
  side,
  change,
  ticket,
  positions,
  count,
  sandbox,
  refresh,
  loading,
}: {
  market: MarginMarket;
  side: MarginSide;
  change: (instrument: Instrument) => void;
  ticket: ReactNode;
  positions: ReactNode;
  count: number | "…" | "—";
  sandbox?: boolean;
  refresh?: () => void;
  loading?: boolean;
}) {
  // Mount on first use, then preserve the example while checking positions.
  const [calc, setCalc] = useState<boolean>();
  const pair = marginPair(market.network, side, market.instrument);
  const { base, quote } = market.instrument;
  const c = market.reserves[pair.collateral],
    d = market.reserves[pair.debt];
  const { price } = risk(market, side, 0n, 0n);
  const options = Object.keys(market.reserves).filter((symbol) => {
    const r = market.reserves[symbol];
    return (
      r.price > 0n &&
      r.active &&
      !r.frozen &&
      r.flash &&
      (r.ltv > 0n ||
        r.borrow ||
        (r.id !== undefined &&
          market.modes?.some((mode) =>
            Boolean(mode.collateral & (1n << BigInt(r.id!))),
          )))
    );
  });
  function pick(key: keyof Instrument) {
    const other = key === "base" ? "quote" : "base";
    const values = options.filter(
      (symbol) =>
        symbol !== pair[other] &&
        !openProblem(
          { ...market, instrument: { ...market.instrument, [key]: symbol } },
          side,
        ),
    );
    // Keep the selection when changing direction, even when the quote asset
    // cannot back a short. Choosing eligible collateral restores the ticket.
    const choices = values.length
      ? values
      : options.filter((symbol) => symbol !== pair[other]);
    return (
      <TokenSelect
        label={key === "base" ? t("Base asset") : t("Quote asset")}
        value={pair[key]}
        options={choices}
        onChange={(symbol) => change({ ...market.instrument, [key]: symbol })}
      />
    );
  }
  return (
    <div className="mt-terminal" data-side={side}>
      <div className="mt-ticker">
        <div className="mt-market">
          <div>
            <span>{t("Trade")}</span>
            {pick("base")}
          </div>
          <button
            type="button"
            className="mt-flip"
            onClick={() => change({ base: quote, quote: base })}
            title={t("Swap base and quote assets")}
            aria-label={t("Swap base and quote assets")}
          >
            <ArrowLeftRight size={16} />
          </button>
          <div>
            <span>{t("Priced in")}</span>
            {pick("quote")}
          </div>
        </div>
        <div>
          <span>{t("Oracle price")}</span>
          <strong>
            {formatBookNumber(price)} {quote}
          </strong>
        </div>
        <div>
          <span>
            {t("Supply APR")} · {pair.collateral}
          </span>
          <strong className="mt-up">
            {pct(Number(c.supplyRate) / Number(RAY))}
          </strong>
        </div>
        <div>
          <span>
            {t("Borrow APR")} · {pair.debt}
          </span>
          <strong>{pct(Number(d.borrowRate) / Number(RAY))}</strong>
        </div>
        <div>
          <span>{t("Max LTV")}</span>
          <strong>
            {pct(Number(collateralTerms(market, side).ltv) / 10000)}
          </strong>
        </div>
        <button
          className="margin-text"
          disabled={loading}
          onClick={refresh}
          aria-label={t("Refresh markets")}
        >
          <RefreshCw size={16} />
        </button>
      </div>
      <div className="mt-layout">
        <div className="mt-data">
          <PriceChart
            key={base + "/" + quote}
            market={market}
            sandbox={sandbox}
          />
        </div>
        {ticket}
      </div>
      <div className="mt-bottom">
        <div className="mt-tabs">
          <button aria-pressed={!calc} onClick={() => calc && setCalc(false)}>
            {t("Open positions")} <span>{count}</span>
          </button>
          <button aria-pressed={!!calc} onClick={() => setCalc(true)}>
            <Calculator size={15} />
            {t("Calculator")}
          </button>
          <small>{calc ? base + " / " + quote : "Aave V3"}</small>
        </div>
        {!calc && positions}
        {calc !== undefined && (
          <div hidden={!calc}>
            <TradeCalculator
              key={base + ":" + quote}
              market={market}
              short={side === "short"}
            />
          </div>
        )}
      </div>
    </div>
  );
}
