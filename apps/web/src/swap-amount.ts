import { MAX_PROTOCOL_FEE_BPS } from "@seal-pool/sdk/protocol-fees";
import {
  AMOUNT_PLACES,
  STABLE_PLACES,
  dustText,
  formatTokenAmount,
  type AmountRounding,
} from "./token-amount";
import * as utils from "ethers";
import { isUsdStable, type TokenSymbol } from "./assets";

export function formatLimitPrice(
  price: number,
  source: TokenSymbol,
  destination: TokenSymbol,
) {
  if (!Number.isFinite(price) || price <= 0) return undefined;
  const formatted = price.toLocaleString("en-US", {
    maximumSignificantDigits: 8,
    notation:
      price < 0.000001 || price >= 1_000_000 ? "scientific" : "standard",
  });
  return `1 ${destination} ≈ ${formatted} ${source}`;
}

/**
 * Display only, as plain digits for a read-only amount field: six decimals (eight for Bitcoin,
 * three for a dollar stablecoin), no grouping, trailing zeros dropped, rounded
 * as the caller says; "< 0.001" for a non-zero amount below the smallest one shown. Never fed
 * back into a check or a submission: those read the exact units.
 */
export function plainSwapAmount(
  value: bigint,
  decimals: number,
  symbol: string,
  rounding: AmountRounding,
) {
  const places = Math.min(
    decimals,
    isUsdStable(symbol) ? STABLE_PLACES : decimals === 8 ? 8 : AMOUNT_PLACES,
  );
  const scale = 10n ** BigInt(decimals - places);
  if (value > 0n && value < scale) return dustText(places);
  const rest = value % scale;
  const rounded =
    value / scale +
    (rest === 0n
      ? 0n
      : rounding === "up" || (rounding === "nearest" && rest * 2n >= scale)
        ? 1n
        : 0n);
  const text = utils.formatUnits(rounded, places);
  return text.includes(".") ? text.replace(/\.?0+$/, "") : text;
}

/**
 * Display only, as every token amount shows (`token-amount.ts`): six decimals at most, three
 * for a dollar stablecoin, rounded as the caller says. Execution keeps exact units.
 */
export const formatSwapAmount = (
  value: bigint,
  decimals: number,
  symbol: string,
  rounding: AmountRounding,
) => formatTokenAmount(value, decimals, symbol, rounding);

/** Hard cap on every SEAL protocol fee, in basis points: 0.25%. Each launches at 0%. */
export { MAX_PROTOCOL_FEE_BPS };

/** The fee rounds down. The largest debit that fits is strictly below balance + 1 before rounding. */
export function maxPoolSwapAmount(balance: bigint, feeBps = 0) {
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > MAX_PROTOCOL_FEE_BPS)
    throw new RangeError("Invalid swap rate");
  return ((balance + 1n) * 10000n - 1n) / (10000n + BigInt(feeBps));
}
