import { useEffect, useId, useRef, useState } from "react";
import { EyeOff } from "lucide-react";
import { forecast, money } from "./math";
import { plural, t } from "../../shared/i18n/core";

export function GrowthChart({
  principal,
  apr,
  years,
  monthly,
  hidden = false,
  onReveal,
  locked = false,
  positions,
}: {
  principal: number;
  apr: number;
  years: number;
  monthly: number;
  hidden?: boolean;
  onReveal?: () => void;
  locked?: boolean;
  positions?: { principal: number; apr: number }[];
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(680);
  const [hover, setHover] = useState<number | null>(null);
  const fill = useId();
  useEffect(() => {
    if (!ref.current) return;
    const observer = new ResizeObserver(([entry]) =>
      setWidth(Math.max(240, entry.contentRect.width)),
    );
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [hidden]);
  if (hidden)
    return (
      <div className="chart-hidden">
        <EyeOff size={23} />
        <span>
          {locked ? t("Private account locked") : t("Balance hidden")}
        </span>
        <button className="button secondary" onClick={onReveal}>
          {locked ? t("Unlock balance") : t("Reveal balance")}
        </button>
      </div>
    );
  const months = Math.round(years * 12);
  // Sample both sides of each month-end contribution so the two curves agree
  // on when money is added; only the blue curve compounds earnings.
  const times = [
    ...new Set([
      ...Array.from({ length: 121 }, (_, i) => (years * i) / 120),
      ...Array.from({ length: months }, (_, i) => (i + 1) / 12 - 1e-8),
    ]),
  ].sort((a, b) => a - b);
  const points = times.map((time) => ({
    time,
    ...forecast(principal, apr, time, monthly, positions),
  }));
  const end = points[points.length - 1];
  const minimum = Math.min(principal, end.balance, end.contributed);
  const maximum = Math.max(principal, end.balance, end.contributed);
  const range = Math.max(maximum - minimum, 1);
  const roughStep = (range * 1.3) / 4;
  const magnitude = 10 ** Math.floor(Math.log10(roughStep));
  const step = [1, 2, 2.5, 5, 10]
    .map((n) => n * magnitude)
    .find((n) => n >= roughStep)!;
  const low = Math.max(0, Math.floor((minimum - range * 0.12) / step) * step);
  const high = Math.ceil((maximum + range * 0.12) / step) * step;
  const ticks = Array.from(
    { length: Math.round((high - low) / step) + 1 },
    (_, i) => low + step * i,
  );
  const decimals = step < 1 ? 2 : 0;
  const right = Math.max(66, money(high, decimals).length * 7.4 + 22);
  const left = 8,
    top = 42,
    bottom = width < 500 ? 225 : 270,
    plotRight = width - right;
  const x = (time: number) => left + (time / years) * (plotRight - left);
  const y = (value: number) =>
    bottom - ((value - low) / (high - low)) * (bottom - top);
  const path = (key: "balance" | "contributed") =>
    points.map((p, i) => `${i ? "L" : "M"}${x(p.time)},${y(p[key])}`).join(" ");
  const active =
    hover === null ? end : points[Math.min(hover, points.length - 1)];
  function select(clientX: number, element: SVGSVGElement) {
    const rect = element.getBoundingClientRect();
    const time = Math.max(
      0,
      Math.min(
        years,
        ((clientX - rect.left - left) / (plotRight - left)) * years,
      ),
    );
    let nearest = 0;
    for (let i = 1; i < points.length; i++)
      if (
        Math.abs(points[i].time - time) < Math.abs(points[nearest].time - time)
      )
        nearest = i;
    setHover(nearest);
  }
  return (
    <div className="chart-wrap" ref={ref}>
      <div className="chart-detail" aria-live="off">
        <span>
          {hover === null
            ? plural(months, "In # months", "In # months")
            : active.time < 0.001
              ? t("Today")
              : t("Month {number}", {
                  number: (active.time * 12).toFixed(1).replace(/\.0$/, ""),
                })}
        </span>
        <strong>{money(active.balance)}</strong>
      </div>
      <svg
        className="growth-chart"
        viewBox={`0 0 ${width} ${bottom + 44}`}
        role="img"
        aria-label={plural(
          months,
          "Projected balance in # months: {balance}. Assumes the current net rate stays the same.",
          "Projected balance in # months: {balance}. Assumes the current net rate stays the same.",
          { balance: money(end.balance) },
        )}
        tabIndex={0}
        onKeyDown={(event) => {
          if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
            event.preventDefault();
            setHover(
              Math.max(
                0,
                Math.min(
                  points.length - 1,
                  (hover ?? points.length - 1) +
                    (event.key === "ArrowRight" ? 1 : -1),
                ),
              ),
            );
          }
        }}
        onBlur={() => setHover(null)}
        onPointerLeave={() => setHover(null)}
        onPointerMove={(event) => select(event.clientX, event.currentTarget)}
        onPointerDown={(event) => select(event.clientX, event.currentTarget)}
      >
        <defs>
          <linearGradient id={fill} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#1571ed" stopOpacity=".18" />
            <stop offset="100%" stopColor="#1571ed" stopOpacity=".015" />
          </linearGradient>
        </defs>
        {ticks.map((tick) => (
          <g key={tick}>
            <line
              x1={left}
              x2={plotRight}
              y1={y(tick)}
              y2={y(tick)}
              className="chart-grid"
              stroke="currentColor"
              strokeDasharray="3 6"
            />
            <text x={plotRight + 18} y={y(tick) + 4} className="chart-label">
              {money(tick, decimals)}
            </text>
          </g>
        ))}
        <path
          d={`${path("balance")} L${plotRight},${bottom} L${left},${bottom} Z`}
          fill={`url(#${fill})`}
        />
        <path
          d={path("contributed")}
          fill="none"
          stroke="#8b9bb2"
          strokeWidth="1.8"
          strokeDasharray="5 5"
        />
        <path
          d={path("balance")}
          fill="none"
          stroke="#1b74ee"
          strokeWidth="3"
          strokeLinejoin="round"
          strokeLinecap="round"
        />
        {hover !== null && (
          <line
            x1={x(active.time)}
            x2={x(active.time)}
            y1={top}
            y2={bottom}
            stroke="#8b9bb2"
            strokeDasharray="3 4"
          />
        )}
        <circle
          cx={x(active.time)}
          cy={y(active.balance)}
          r="5"
          fill="#1b74ee"
          stroke="var(--surface)"
          strokeWidth="3"
        />
        {Array.from({ length: width < 500 ? 3 : 5 }, (_, i) => {
          const count = width < 500 ? 2 : 4;
          return (
            <text
              key={i}
              x={x((years * i) / count)}
              y={bottom + 30}
              textAnchor={i === 0 ? "start" : i === count ? "end" : "middle"}
              className="chart-label"
            >
              {i === 0
                ? t("Today")
                : t("{months} mo", {
                    months: ((months * i) / count)
                      .toFixed(1)
                      .replace(/\.0$/, ""),
                  })}
            </text>
          );
        })}
      </svg>
    </div>
  );
}
