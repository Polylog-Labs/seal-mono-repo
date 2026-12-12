import { en } from "../../shared/i18n/core";
import type { TokenSymbol } from "./assets";

const MINUTE = 60_000;
/** How long a new link works unless the sender picks otherwise: a week. */
export const LINK_DEFAULT_MINUTES = 7 * 1440;
/** At least an hour, so a claim's proof can't outlast the link. */
export const LINK_MIN_MINUTES = 60;
/** At most 30 days: a link is cash, best spent soon. The sender can take it back sooner. */
export const LINK_MAX_MINUTES = 30 * 1440;

/**
 * The most one link may carry, per asset: a link is like cash, and anyone who
 * sees it can take it. Larger amounts belong at an address.
 */
export const LINK_CAPS: Partial<Record<TokenSymbol, string>> = {
  USDC: "1000",
  USDT: "1000",
  DAI: "1000",
  PYUSD: "1000",
  EURC: "1000",
  ETH: "0.5",
  WETH: "0.5",
  wstETH: "0.5",
  WBTC: "0.02",
  XAUT: "0.5",
};

/** Why a link can't work for `minutes`, or undefined when it can. */
export function linkExpiryError(minutes: number) {
  if (!Number.isFinite(minutes) || minutes < LINK_MIN_MINUTES)
    return en("A link must work for at least 1 hour.");
  if (minutes > LINK_MAX_MINUTES)
    return en("A link can work for at most 30 days.");
  return undefined;
}

export const linkExpiry = (minutes: number, now = Date.now()) =>
  now + Math.round(minutes * MINUTE);

/** Whether `amount` (asset units, as typed) is within the link cap. */
export function linkCapError(symbol: TokenSymbol, amount: string) {
  const cap = LINK_CAPS[symbol];
  if (!cap) return en("Payment links aren’t available for this asset.");
  const value = Number(amount);
  return value > Number(cap)
    ? en`A link can hold at most ${cap} ${symbol}. Anyone who sees it can claim it, so send more to an address instead.`
    : undefined;
}
