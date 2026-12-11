import { MAX_PROTOCOL_FEE_BPS } from "@seal-pool/sdk/protocol-fees";
import { formatTokenAmount, type AmountRounding } from "./token-amount";
import * as utils from "ethers";
import type { TokenSymbol } from "./assets";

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
 * Display only, as plain digits for an amount field: six decimals (eight for Bitcoin), no
 * grouping, trailing zeros dropped. `down` never shows more than `value`, for a minimum.
 */
export function plainSwapAmount(value: bigint, decimals: number, down = false) {
  const places = Math.min(decimals, decimals === 8 ? 8 : 6);
  const scale = 10n ** BigInt(decimals - places);
  const rounded = down ? value / scale : (value + scale / 2n) / scale;
  const text = utils.formatUnits(rounded, places);
  return text.includes(".") ? text.replace(/\.?0+$/, "") : text;
}

/**
 * Display only, as every token amount shows (`token-amount.ts`): six decimals at most, down
 * unless it is paid. Execution keeps exact units.
 */
export const formatSwapAmount = (
  value: bigint,
  decimals: number,
  rounding: AmountRounding = "down",
) => formatTokenAmount(value, decimals, rounding);

/** Hard cap on every SEAL protocol fee, in basis points: 0.25%. Each launches at 0%. */
export { MAX_PROTOCOL_FEE_BPS };

/** Fee is charged on top; integer arithmetic keeps MAX within the balance. */
export function maxPoolSwapAmount(balance: bigint, feeBps = 0) {
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > MAX_PROTOCOL_FEE_BPS)
    throw new RangeError("Invalid swap rate");
  return (balance * 10000n) / (10000n + BigInt(feeBps));
}
