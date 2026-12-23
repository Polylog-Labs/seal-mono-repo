import { memo, useEffect, useId, useState } from "react";
import {
  ChartCandlestick,
  ChartNoAxesCombined,
  ChevronLeft,
  ChevronRight,
} from "lucide-react";
import { t } from "../../../shared/i18n/core";
import { useCandlePreference } from "../components/TradingSettings";
import { formatBookNumber } from "../components/trade/order-book";
import type { MarginMarket } from "./quotes";
import {
  intervals,
  priceHistory,
  type ChartData,
  type Interval,
} from "./candles";
import { ChartSkeleton } from "./MarketSkeleton";
import { pct } from "./format";

/** Only replace the displayed series after the next read, and never show a
 * previous pair's chart when changing market or interval. */
function useHistory(
  market: MarginMarket,
  base: string,
  quote: string,
  minutes: Interval,
  sandbox: boolean,
) {
  const enabled = useCandlePreference(sandbox);
  const [data, setData] = useState<{ key: string; data: ChartData }>();
  const key = [
    market.network.aave,
    market.reserves[base].address,
    market.reserves[quote].address,
    minutes,
    enabled,
  ].join("/");
  useEffect(() => {
    let current = true;
    void priceHistory(market, base, quote, minutes, enabled).then((next) => {
      if (current) setData({ key, data: next });
    });
    return () => {
      current = false;
    };
  }, [key, market, base, quote, minutes, enabled]);
  return { enabled, series: data?.key === key ? data.data : undefined };
}

const iso = (time: number) => new Date(time * 1000).toISOString();
const moveLabel = (value: number) => (value > 0 ? "+" : "") + pct(value);

export const YieldHistory = memo(function YieldHistory({
  market,
  sandbox,
}: {
  market: MarginMarket;
  sandbox?: boolean;
}) {
  const gradient = useId();
  const { series } = useHistory(market, "wstETH", "WETH", 240, !!sandbox);
  const [cursor, setCursor] = useState<number>();
  const points = series?.points ?? [];
  const values = points.map((p) => p.close);
  const last = points.length - 1;
  const index = Math.min(cursor ?? last, last);
  const lower = Math.min(...values),
    upper = Math.max(...values);
  const x = (i: number) => (100 * i) / last;
  const y = (v: number) =>
    upper === lower ? 50 : 92 - ((v - lower) / (upper - lower)) * 84;
  const path = values.map((v, i) => x(i) + "," + y(v)).join(" ");
  const delta = values[index] / values[0] - 1;
  const span =
    last > 0
      ? Math.round((points[last].time - points[0].time + 14400) / 3600)
      : 0;
  return (
    <div className="margin-history">
      {!series ? (
        <ChartSkeleton />
      ) : last < 1 ? (
        <span role="status">
          {t("Price history is unavailable for this pool and interval.")}
        </span>
      ) : (
        <>
          <div className="margin-between">
            <span>
              {cursor === undefined
                ? series?.source +
                  " · " +
                  (span >= 48 ? Math.floor(span / 24) + "d" : span + "h")
                : iso(points[index].time).slice(5, 16).replace("T", " ") +
                  " UTC"}
            </span>
            <span>
              {formatBookNumber(values[index], 8)} WETH　
              <b className={delta < 0 ? "margin-negative" : "margin-positive"}>
                {moveLabel(delta)}
              </b>
            </span>
          </div>
          <div
            className="margin-spark"
            role="group"
            tabIndex={0}
            aria-label={t("Price history")}
            onPointerMove={(e) => {
              const box = e.currentTarget.getBoundingClientRect();
              setCursor(
                Math.max(
                  0,
                  Math.round((last * (e.clientX - box.left)) / box.width),
                ),
              );
            }}
            onPointerLeave={() => setCursor(undefined)}
            onBlur={() => setCursor(undefined)}
            onKeyDown={(e) => {
              if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                e.preventDefault();
                setCursor(
                  Math.max(
                    0,
                    Math.min(last, index + (e.key === "ArrowLeft" ? -1 : 1)),
                  ),
                );
              }
              if (e.key === "Escape") setCursor(undefined);
            }}
          >
            <svg
              viewBox="0 0 100 100"
              preserveAspectRatio="none"
              aria-hidden="true"
            >
              <defs>
                <linearGradient id={gradient} x2="0" y2="1">
                  <stop stopColor="var(--blue)" stopOpacity=".23" />
                  <stop offset="1" stopColor="var(--blue)" stopOpacity="0" />
                </linearGradient>
              </defs>
              <polygon
                points={"0,100 " + path + " 100,100"}
                fill={"url(#" + gradient + ")"}
              />
              <polyline
                points={path}
                stroke="var(--blue)"
                fill="none"
                vectorEffect="non-scaling-stroke"
                strokeWidth="1.8"
                strokeLinejoin="round"
              />
            </svg>
            <i style={{ left: x(index) + "%", top: y(values[index]) + "%" }} />
          </div>
        </>
      )}
    </div>
  );
});

export const PriceChart = memo(function PriceChart({
  market,
  sandbox,
}: {
  market: MarginMarket;
  sandbox?: boolean;
}) {
  const [minutes, setMinutes] = useState<Interval>(15);
  const [line, setLine] = useState(false);
  const [offset, setOffset] = useState(0);
  const [cursor, setCursor] = useState<number>();
  const { base, quote } = market.instrument;
  const { enabled, series } = useHistory(
    market,
    base,
    quote,
    minutes,
    !!sandbox,
  );
  const candles = series?.source === "GeckoTerminal" && !line;
  const all = series?.points ?? [];
  const size = minutes >= 60 ? 168 : 96;
  const end = all.length - Math.min(offset, Math.max(0, all.length - size));
  const data = all.slice(Math.max(0, end - size), end);
  const count = data.length;
  const last = data[count - 1];
  const selectedIndex = Math.min(cursor ?? count - 1, count - 1);
  const selected = data[selectedIndex];
  const bars =
    series?.source === "GeckoTerminal"
      ? series.points.slice(end - count, end)
      : [];
  const candle = bars[selectedIndex];
  const lower = Math.min(
    ...(candles ? bars.map((p) => p.low) : data.map((p) => p.close)),
  );
  const upper = Math.max(
    ...(candles ? bars.map((p) => p.high) : data.map((p) => p.close)),
  );
  const maxVolume = Math.max(1, ...bars.map((b) => b.volume));
  const pad = Math.max((upper - lower) * 0.1, upper * 0.00001);
  const top = upper + pad,
    bottom = lower - pad;
  const y = (p: number) => (100 * (top - p)) / (top - bottom);
  const stamp = (i: number) => iso(data[i].time);
  const move = last ? last.close / (bars[0]?.open ?? data[0].close) - 1 : 0;
  const x = (i: number) => (100 * (i + 0.5)) / count;
  const show = (i: number) => setCursor(Math.min(count - 1, Math.max(0, i)));
  return (
    <section className="mt-chart">
      <header className="mt-toolbar">
        <div role="group" aria-label={t("Chart interval")}>
          {intervals.map((step) => (
            <button
              type="button"
              aria-pressed={minutes === step}
              key={step}
              onClick={() => {
                setMinutes(step);
                setCursor(undefined);
                setOffset(0);
              }}
            >
              {step >= 60 ? step / 60 + "h" : step + "m"}
            </button>
          ))}
        </div>
        {enabled && (
          <div role="group" aria-label={t("Chart style")}>
            <button
              aria-pressed={candles}
              disabled={!bars.length}
              onClick={() => setLine(false)}
              aria-label={t("Candles")}
            >
              <ChartCandlestick size={16} />
            </button>
            <button
              aria-pressed={!candles}
              onClick={() => setLine(true)}
              aria-label={t("Line")}
            >
              <ChartNoAxesCombined size={16} />
            </button>
          </div>
        )}
        {all.length > size && (
          <div>
            <button
              aria-label={t("Earlier prices")}
              disabled={end <= size}
              onClick={() =>
                setOffset(Math.min(all.length - size, offset + size))
              }
            >
              <ChevronLeft size={15} />
            </button>
            <button
              aria-label={t("Later prices")}
              disabled={offset === 0}
              onClick={() => setOffset(Math.max(0, offset - size))}
            >
              <ChevronRight size={15} />
            </button>
          </div>
        )}
        <small>{series?.source}</small>
      </header>
      {last ? (
        <>
          <div className="mt-legend">
            <b>
              {base}/{quote}
            </b>
            {candles && (
              <span>
                O {formatBookNumber(candle.open)}　H{" "}
                {formatBookNumber(candle.high)}　L{" "}
                {formatBookNumber(candle.low)}　C
              </span>
            )}
            <strong
              className={
                selected.close >= (candle?.open ?? data[0].close)
                  ? "mt-up"
                  : "mt-down"
              }
            >
              {formatBookNumber(selected.close)}
            </strong>
            <span className={move >= 0 ? "mt-up" : "mt-down"}>
              {moveLabel(move)}
            </span>
            <time dateTime={stamp(selectedIndex)}>
              {stamp(selectedIndex).slice(5, 16).replace("T", " ")} UTC
            </time>
          </div>
          <div
            className="mt-plot"
            tabIndex={0}
            role="group"
            aria-label={t("Price history")}
            onKeyDown={(e) => {
              if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                e.preventDefault();
                show(selectedIndex + (e.key === "ArrowRight" ? 1 : -1));
              }
              if (e.key === "Escape") setCursor(undefined);
            }}
            onPointerMove={(e) => {
              const box = e.currentTarget.getBoundingClientRect();
              show(Math.floor((count * (e.clientX - box.left)) / box.width));
            }}
            onBlur={() => setCursor(undefined)}
            onPointerLeave={() => setCursor(undefined)}
          >
            {[0, 1, 2, 3, 4, 5].map((i) => (
              <div className="mt-level" key={i} style={{ top: i * 20 + "%" }}>
                <span>{formatBookNumber(top - ((top - bottom) * i) / 5)}</span>
              </div>
            ))}
            {[0.06, 0.28, 0.5, 0.72, 0.94].map((f) => {
              const i = Math.floor(f * (count - 1));
              return (
                <div className="mt-time" key={f} style={{ left: x(i) + "%" }}>
                  <span>
                    {minutes >= 60
                      ? stamp(i).slice(5, 10)
                      : stamp(i).slice(11, 16)}
                  </span>
                </div>
              );
            })}
            <svg
              aria-hidden="true"
              className="mt-lines"
              viewBox="0 0 100 100"
              preserveAspectRatio="none"
            >
              {candles ? (
                bars.map((b, i) => (
                  <g
                    key={b.time}
                    className={b.close >= b.open ? "mt-up" : "mt-down"}
                  >
                    <line
                      x1={x(i)}
                      x2={x(i)}
                      y1={y(b.high)}
                      y2={y(b.low)}
                      stroke="currentColor"
                      vectorEffect="non-scaling-stroke"
                    />
                    <rect
                      x={x(i) - (0.36 * 100) / count}
                      width={(0.72 * 100) / count}
                      y={y(Math.max(b.open, b.close))}
                      height={Math.max(0.38, Math.abs(y(b.open) - y(b.close)))}
                      fill="currentColor"
                    />
                    <rect
                      x={x(i) - (0.36 * 100) / count}
                      y={120 - (16 * b.volume) / maxVolume}
                      width={(0.72 * 100) / count}
                      height={(16 * b.volume) / maxVolume}
                      opacity=".48"
                      fill="currentColor"
                    />
                  </g>
                ))
              ) : (
                <polyline
                  fill="none"
                  stroke="var(--blue)"
                  strokeWidth={2}
                  vectorEffect="non-scaling-stroke"
                  strokeLinejoin="round"
                  points={data.map((b, i) => x(i) + "," + y(b.close)).join(" ")}
                />
              )}
            </svg>
            <div
              className={"mt-price " + (move >= 0 ? "mt-up" : "mt-down")}
              style={{ top: y(last.close) + "%" }}
            >
              <b>{formatBookNumber(last.close)}</b>
            </div>
            {cursor !== undefined && (
              <div
                className="mt-cross"
                style={{ left: x(selectedIndex) + "%" }}
              >
                <i style={{ top: y(selected.close) + "%" }} />
                <b>{stamp(selectedIndex).slice(11, 16)} UTC</b>
              </div>
            )}
          </div>
        </>
      ) : !series ? (
        <ChartSkeleton />
      ) : (
        <div className="mt-chart-status" role="status">
          {t("Price history is unavailable for this pool and interval.")}
        </div>
      )}
    </section>
  );
});
