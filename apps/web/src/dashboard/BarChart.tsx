import { useState } from "react";
import { dateLocale, plural, t } from "../../../shared/i18n/core";
import { commify, decimalUnits } from "../number-format";
import type { Range } from "./ranges";

export const exact = (amount: bigint, decimals: number) =>
  commify(decimalUnits(amount, decimals)).replace(/\.0$/, "");

// Only the axis uses abbreviated numbers. Each bar keeps its full value.
const compact = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumSignificantDigits: 3,
});

export function dayText(day: number, year = true) {
  return new Date(day * 86_400_000).toLocaleDateString(dateLocale(), {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
    year: year ? "numeric" : undefined,
  });
}

export function PeriodPicker({
  range,
  setRange,
}: {
  range: Range;
  setRange: (range: Range) => void;
}) {
  return (
    <div className="dashboard-period">
      {([7, 30, "all"] as const).map((value) => (
        <button
          type="button"
          key={value}
          aria-pressed={range === value}
          onClick={() => setRange(value)}
        >
          {value === "all" ? t("All time") : plural(value, "# day", "# days")}
        </button>
      ))}
    </div>
  );
}

export function BarChart({
  title,
  empty,
  buckets,
  format,
  decimals,
}: {
  title: string;
  empty: string;
  buckets: { start: number; end: number; amount: bigint; secondary?: bigint }[];
  format: (amount: bigint) => string;
  decimals: number;
}) {
  const [active, setActive] = useState<number>();
  const selected = buckets[active ?? -1] ?? buckets.at(-1)!;
  const max = buckets.reduce((a, b) => (b.amount > a ? b.amount : a), 0n);
  const tick = (amount: bigint) => {
    const value = Number(amount) / 10 ** decimals;
    return value < 0.0001 || value >= 1e15
      ? value.toExponential(2)
      : compact.format(value);
  };
  const showYear = buckets.at(-1)!.end - buckets[0].start >= 365;
  const label = (bucket: typeof selected) =>
    (bucket.start === bucket.end
      ? dayText(bucket.start)
      : dayText(bucket.start) + " – " + dayText(bucket.end)) +
    " · " +
    format(bucket.amount);
  return max ? (
    <div className="dashboard-plot">
      <div className="dashboard-scale" aria-hidden="true">
        <span>{tick(max)}</span>
        <span>{max % 2n === 0n ? tick(max / 2n) : ""}</span>
        <span>0</span>
      </div>
      <div className="dashboard-bars" role="group" aria-label={title}>
        {buckets.map((bucket, i) => (
          <button
            type="button"
            key={bucket.start}
            aria-label={label(bucket)}
            aria-pressed={selected === bucket}
            tabIndex={selected === bucket ? 0 : -1}
            onKeyDown={(event) => {
              const step =
                event.key === "ArrowRight"
                  ? 1
                  : event.key === "ArrowLeft"
                    ? -1
                    : 0;
              if (!step) return;
              event.preventDefault();
              const bars =
                event.currentTarget.parentElement!.querySelectorAll("button");
              bars[(i + step + bars.length) % bars.length].focus();
            }}
            onFocus={() => setActive(i)}
            onMouseEnter={() => setActive(i)}
            onClick={() => setActive(i)}
          >
            <span
              style={{
                height:
                  String(Number((bucket.amount * 10000n) / max) / 100) + "%",
                minHeight: bucket.amount ? 4 : 0,
              }}
            >
              {bucket.secondary !== undefined && bucket.secondary > 0n && (
                <span
                  style={{
                    height:
                      Number((bucket.secondary * 10000n) / bucket.amount) /
                        100 +
                      "%",
                  }}
                />
              )}
            </span>
          </button>
        ))}
      </div>
      <div className="dashboard-axis" aria-hidden="true">
        <span>{dayText(buckets[0].start, showYear)}</span>
        {buckets.length > 1 && (
          <span>{dayText(buckets.at(-1)!.end, showYear)}</span>
        )}
      </div>
      <p className="dashboard-caption" aria-live="polite">
        {label(selected)}
      </p>
    </div>
  ) : (
    <p className="dashboard-empty">{empty}</p>
  );
}
