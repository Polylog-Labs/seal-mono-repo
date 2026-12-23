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
import { normalizeAmountInput } from "../math";
import { pct, priceText, Row, healthText, amount, title } from "./Details";
import { PriceChart } from "./PriceChart";
import {
  collateralTerms,
  openProblem,
  RAY,
  risk,
  unit,
  type Exposure,
  type MarginMarket,
} from "./quotes";
import "./terminal.css";

function Scenario({
  market,
  exposure,
}: {
  market: MarginMarket;
  exposure?: Exposure;
}) {
  const [target, setTarget] = useState("");
  const { base, quote } = market.instrument;
  const price =
    Number(market.reserves[base].price) / Number(market.reserves[quote].price);
  const next = Number(target);
  const short = exposure?.side === "short";
  const size = exposure
    ? Number(short ? exposure.debt : exposure.collateral) /
      Number(unit(market, base))
    : 0;
  const pnl =
    next > 0 && size ? size * (next - price) * (short ? -1 : 1) : undefined;
  const liq =
    exposure &&
    risk(market, exposure.side, exposure.collateral, exposure.debt).liquidation;
  const atRisk = next > 0 && liq && (short ? next >= liq : next <= liq);
  return (
    <div className="mt-calc">
      <div>
        <label htmlFor="mt-target">
          {t("Target price")} ({quote})
        </label>
        <input
          id="mt-target"
          inputMode="decimal"
          autoComplete="off"
          placeholder={formatBookNumber(price)}
          value={target}
          onChange={(e) => setTarget(normalizeAmountInput(e.target.value))}
        />
        <div className="mt-presets">
          {[-10, -5, 5, 10].map((move) => (
            <button
              key={move}
              onClick={() =>
                setTarget(
                  String(Number((price * (1 + move / 100)).toPrecision(8))),
                )
              }
            >
              {move > 0 ? "+" : ""}
              {move}%
            </button>
          ))}
        </div>
      </div>
      <dl>
        <Row label={t("Position size")}>
          {size ? formatBookNumber(size) + " " + base : "—"}
        </Row>
        <Row label={t("Price P&L")}>
          <span
            className={pnl === undefined ? "" : pnl >= 0 ? "mt-up" : "mt-down"}
          >
            {pnl === undefined || atRisk ? "—" : priceText(quote, pnl)}
          </span>
        </Row>
        <p>
          {atRisk
            ? t("The target price crosses the estimated liquidation price.")
            : t(
                "Uses the ticket size and current oracle price. Excludes fees, interest and slippage.",
              )}
        </p>
      </dl>
    </div>
  );
}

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
  exposure,
  sandbox,
  refresh,
  loading,
}: {
  market: MarginMarket;
  side: MarginSide;
  change: (instrument: Instrument) => void;
  ticket: ReactNode;
  positions: ReactNode;
  count: number;
  exposure?: Exposure;
  sandbox?: boolean;
  refresh?: () => void;
  loading?: boolean;
}) {
  const [calc, setCalc] = useState(false);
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
          <button aria-pressed={!calc} onClick={() => setCalc(false)}>
            {t("Open positions")} <span>{count}</span>
          </button>
          <button aria-pressed={calc} onClick={() => setCalc(true)}>
            <Calculator size={15} />
            {t("Calculator")}
          </button>
          <small>{calc ? title(side, base) + " / " + quote : "Aave V3"}</small>
        </div>
        {calc ? (
          <Scenario
            key={base + ":" + quote}
            market={market}
            exposure={exposure}
          />
        ) : (
          positions
        )}
      </div>
    </div>
  );
}
