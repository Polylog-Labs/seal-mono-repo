import { money } from "../math";
import type { UsdPrices } from "../prices";
import type { TokenSymbol } from "../types";

/** Reference values use the unrounded token amounts. Never derive them from display text. */
export function tradeValue(
  prices: UsdPrices,
  symbol: string,
  amount: string | number,
) {
  const price = prices[symbol as TokenSymbol]?.usd;
  const value = Number(amount) * (price ?? 0);
  return value > 0 && Number.isFinite(value) ? value : undefined;
}

export interface TradeValues {
  sell?: number;
  buy?: number;
}

const percentage = new Intl.NumberFormat("en-US", {
  style: "percent",
  signDisplay: "exceptZero",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

export function TradeUsd({ value, sold }: { value?: number; sold?: number }) {
  if (!value) return <>≈ —</>;
  const change = sold ? value / sold - 1 : undefined;
  const delta =
    change !== undefined && Number.isFinite(change)
      ? percentage.format(change)
      : undefined;
  return (
    <>
      ≈ {value < 0.01 ? "<$0.01" : money(value)}
      {delta && (
        <span className={delta.startsWith("+") ? "trade-usd-gain" : undefined}>
          {" "}
          ({delta})
        </span>
      )}
    </>
  );
}
