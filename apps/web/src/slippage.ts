import { isUsdStable } from "./assets";

/** Percent input is converted to integer basis points without floating-point rounding. */
export function parseSlippageBps(value: string): number | undefined {
  if (!/^(?:\d{1,2}(?:\.\d{0,2})?|\.\d{1,2})$/.test(value)) return undefined;
  const [whole, fraction = ""] = value.split(".");
  return Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
}

/**
 * The maximum-slippage presets. A swap's minimum is the quote less the slippage, then less the
 * solver's gas and the protocol fee (`marketAuctionStart`): the slippage is room for the price
 * to move, never for those fees, so 0.1% is enough between two dollar stablecoins.
 */
export const SLIPPAGE_PRESETS = ["0.1", "0.5", "1"] as const;
export const DEFAULT_SLIPPAGE = "0.5";
/** A market swap between two dollar stablecoins: they trade within a few bps of 1:1. */
export const STABLE_SLIPPAGE = "0.1";

/**
 * The max slippage a ticket starts from, until the person sets their own: 0.1% for a market
 * swap between two dollar stablecoins, where 0.5% would let 1,000 USDC fill for about 994 USDT,
 * and 0.5% otherwise. Private quotes keep 0.5% on every pair: a maker quotes under the
 * reference by its spread (30 bps by default), which 0.1% would refuse.
 */
export const defaultSlippage = (
  sell: string,
  buy: string,
  route: "market" | "rfq",
) =>
  route === "market" && isUsdStable(sell) && isUsdStable(buy)
    ? STABLE_SLIPPAGE
    : DEFAULT_SLIPPAGE;
export const SWAP_QUOTE_DEBOUNCE_MS = 300;
export const SWAP_QUOTE_REFRESH_MS = 30_000;
// Leave time for slower devices, the single-worker fallback and wallet review.
// The committed minimum output still bounds slippage throughout this deadline.
export const SWAP_QUOTE_LIFETIME_SECONDS = 60 * 60;
