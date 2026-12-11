import { normalizeAmountInput } from "../../math";
import { useId, useState } from "react";
import { ArrowDownUp } from "lucide-react";
import { TokenBadge } from "../TokenBadge";
import type { TokenSymbol } from "../../types";
import { inputNumber } from "./order-book";
import { t } from "../../../../shared/i18n/core";
import { Rich } from "../../../../shared/i18n/Rich";

const PRESETS = [1, 5, 10];

/**
 * "When 1 X is worth …" price entry with market presets. `price` is always
 * the amount of `destination` per one `source`; inverting only changes how
 * it is displayed and typed.
 */
export function LimitPricePanel({
  source,
  destination,
  price,
  market,
  onPrice,
  disabled,
}: {
  source: TokenSymbol;
  destination: TokenSymbol;
  price: string;
  market?: number;
  onPrice: (price: string) => void;
  disabled?: boolean;
}) {
  const id = useId();
  const [inverted, setInverted] = useState(false);
  const [draft, setDraft] = useState<string>();
  const value = Number(price);
  const shown =
    draft ?? (inverted ? (value > 0 ? inputNumber(1 / value) : "") : price);
  const base = inverted ? destination : source;
  const quote = inverted ? source : destination;
  const adjustment =
    market && value > 0 ? ((value - market) / market) * 100 : undefined;
  const selected =
    adjustment === undefined
      ? undefined
      : Math.abs(adjustment) < 0.005
        ? 0
        : PRESETS.find((preset) => Math.abs(adjustment - preset) < 0.005);
  const custom =
    adjustment !== undefined && selected === undefined
      ? `${adjustment > 0 ? "+" : ""}${adjustment.toFixed(Math.abs(adjustment) < 10 ? 2 : 1)}%`
      : undefined;
  function type(text: string) {
    const clean = normalizeAmountInput(text);
    setDraft(clean);
    const typed = Number(clean);
    onPrice(typed > 0 ? (inverted ? inputNumber(1 / typed, 12) : clean) : "");
  }
  function preset(percent: number) {
    if (!market) return;
    setDraft(undefined);
    onPrice(inputNumber(market * (1 + percent / 100), 12));
  }
  return (
    <div className="limit-price-panel">
      <div className="limit-price-label">
        <label htmlFor={id}>
          <Rich
            text="When 1 <asset>{asset}</asset> is worth"
            values={{ asset: base }}
            tags={{
              asset: (text) => (
                <>
                  <TokenBadge symbol={base} small /> <strong>{text}</strong>
                </>
              ),
            }}
          />
        </label>
        <button
          type="button"
          className="limit-price-invert"
          aria-label={t("Show price in {base} per {quote}", { base, quote })}
          aria-pressed={inverted}
          disabled={disabled}
          onClick={() => {
            setDraft(undefined);
            setInverted(!inverted);
          }}
        >
          <ArrowDownUp size={16} aria-hidden="true" />
        </button>
      </div>
      <div className="limit-price-line">
        <input
          id={id}
          inputMode="decimal"
          autoComplete="off"
          placeholder="0"
          value={shown}
          disabled={disabled}
          onChange={(event) => type(event.target.value)}
          onBlur={() => setDraft(undefined)}
        />
        <span className="limit-price-quote">
          <TokenBadge symbol={quote} small /> {quote}
        </span>
      </div>
      <div
        className="chip-row"
        role="group"
        aria-label={t("Price relative to market")}
      >
        <button
          type="button"
          className="chip"
          aria-pressed={selected === 0}
          disabled={disabled || !market}
          onClick={() => preset(0)}
        >
          {custom ?? t("Market", undefined, "order")}
        </button>
        {PRESETS.map((percent) => (
          <button
            type="button"
            key={percent}
            className="chip"
            aria-pressed={selected === percent}
            disabled={disabled || !market}
            onClick={() => preset(percent)}
          >
            +{percent}%
          </button>
        ))}
        {market !== undefined && (
          <span className="limit-price-market">
            {t("Market {price}", {
              price: inputNumber(inverted ? 1 / market : market),
            })}
          </span>
        )}
      </div>
    </div>
  );
}
