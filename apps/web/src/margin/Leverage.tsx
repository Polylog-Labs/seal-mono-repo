import { useState } from "react";
import { t } from "../../../shared/i18n/core";
import { normalizeAmountInput } from "../math";

export const leverageLabel = (n: number) =>
  (n / 100).toFixed(n % 10 === 0 ? 1 : 2) + "×";

function stops(min: number, end: number) {
  const gap = (end - min) / 4;
  const step = gap >= 100 ? 100 : gap >= 60 ? 50 : 10;
  const middle = [1, 2, 3].map(
    (i) => Math.round((min + i * gap) / step) * step,
  );
  return [min, ...middle, end];
}

export default function Leverage({
  value,
  short,
  scale,
  change,
  disabled,
}: {
  value: number;
  short: boolean;
  scale: number;
  change: (value: number) => void;
  disabled?: boolean;
}) {
  const [draft, setDraft] = useState<string>();
  const min = short ? 100 : 110;
  // The rail covers Aave's current LTV range. The field can extend it
  // without silently clipping the user's entry to a UI maximum.
  const end = Math.max(scale, value);
  const progress = (n: number) => ((n - min) * 100) / (end - min) + "%";
  const set = (n: number) => {
    setDraft(undefined);
    change(n);
  };
  return (
    <div className="margin-leverage">
      <div className="margin-between">
        <label htmlFor="margin-leverage">{t("Leverage")}</label>
        <div className="margin-multiple" data-high={value > 300 || undefined}>
          <input
            id="margin-multiplier"
            disabled={disabled}
            aria-label={t("Leverage multiplier")}
            inputMode="decimal"
            autoComplete="off"
            value={draft ?? leverageLabel(value).slice(0, -1)}
            onFocus={(event) => event.target.select()}
            onChange={(event) => {
              const text = normalizeAmountInput(event.target.value);
              if (!/^\d*(?:\.\d{0,2})?$/.test(text)) return;
              const n = Math.round(Number(text) * 100);
              if (text !== "." && !Number.isSafeInteger(n)) return;
              setDraft(text);
              if (n >= min) change(n);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === "Escape")
                event.currentTarget.blur();
            }}
            onBlur={() => setDraft(undefined)}
          />
          <span aria-hidden="true">×</span>
        </div>
      </div>
      <input
        id="margin-leverage"
        disabled={disabled}
        type="range"
        min={min}
        max={end}
        step="1"
        value={value}
        aria-valuetext={leverageLabel(value)}
        style={{ backgroundSize: progress(value) + " 6px, 100% 6px" }}
        onChange={(event) => set(event.target.valueAsNumber)}
      />
      <div className="margin-stops">
        {stops(min, end).map((stop) => (
          <button
            key={stop}
            disabled={disabled}
            type="button"
            style={{ left: progress(stop) }}
            onClick={() => set(stop)}
            aria-pressed={value === stop}
          >
            {leverageLabel(stop)}
          </button>
        ))}
      </div>
    </div>
  );
}
