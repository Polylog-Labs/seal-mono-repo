import { commify } from "./number-format";

/**
 * How every token amount is shown, whatever the token: at most six decimal places, trailing
 * zeros dropped, thousands grouped, and "< 0.000001" for dust. Display only: execution keeps
 * exact units, and reviews keep them in a tooltip.
 *
 * The rounding follows what the amount is to the person, so the display never promises more
 * than the chain gives: down for what they receive or can spend (balances, minimums, Max), up
 * for what they pay (fees).
 */
export type AmountRounding = "down" | "up" | "nearest";

/** The most decimal places any token amount shows. */
export const AMOUNT_PLACES = 6;
/** Shown for a non-zero amount below the smallest one shown. */
export const DUST_TEXT = `< 0.${"0".repeat(AMOUNT_PLACES - 1)}1`;

/** "1,993.94", "0.000312", "< 0.000001": `value` in units of `decimals`. */
export function formatTokenAmount(
  value: bigint,
  decimals: number,
  rounding: AmountRounding = "down",
): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 80)
    throw new RangeError("Invalid token decimals");
  const sign = value < 0n ? "-" : "";
  const magnitude = value < 0n ? -value : value;
  const places = Math.min(decimals, AMOUNT_PLACES);
  const scale = 10n ** BigInt(decimals - places);
  if (magnitude > 0n && magnitude < scale) return `${sign}${DUST_TEXT}`;
  const rest = magnitude % scale;
  const kept =
    magnitude / scale +
    (rounding === "up"
      ? rest > 0n
        ? 1n
        : 0n
      : rounding === "nearest"
        ? rest * 2n >= scale
          ? 1n
          : 0n
        : 0n);
  const unit = 10n ** BigInt(places);
  const fraction = places
    ? (kept % unit).toString().padStart(places, "0").replace(/0+$/, "")
    : "";
  return `${sign}${commify((kept / unit).toString())}${fraction ? `.${fraction}` : ""}`;
}

/** "0.37 USDC": an amount with its symbol, as `formatTokenAmount` shows it. */
export const tokenAmountText = (
  value: bigint,
  decimals: number,
  symbol: string,
  rounding: AmountRounding = "down",
) => `${formatTokenAmount(value, decimals, rounding)} ${symbol}`;

/**
 * A JavaScript number of tokens, as `formatTokenAmount` shows it. Read through its shortest
 * decimal form, so 1.13 rounds down to 1.13, not to the binary 1.129999….
 */
export function formatTokenNumber(
  value: number,
  rounding: AmountRounding = "down",
): string {
  if (!Number.isFinite(value)) return "—";
  const [whole, fraction = ""] = numberDigits(value).split(".");
  const places = Math.min(fraction.length, 20);
  return formatTokenAmount(
    BigInt(`${whole}${fraction.slice(0, places)}`),
    places,
    rounding,
  );
}

/** Plain decimal digits for a finite number: no exponent, at most 15 significant digits. */
function numberDigits(value: number): string {
  const text = String(Number(value.toPrecision(15)));
  if (!/e/i.test(text)) return text;
  // Below 1e-6 or from 1e21: write the exponent out.
  const [mantissa, exponent] = text.toLowerCase().split("e");
  const negative = mantissa.startsWith("-");
  const [int, frac = ""] = mantissa.replace("-", "").split(".");
  const digits = int + frac;
  const shift = Number(exponent) + int.length;
  const plain =
    shift <= 0
      ? `0.${"0".repeat(-shift)}${digits}`
      : shift >= digits.length
        ? digits + "0".repeat(shift - digits.length)
        : `${digits.slice(0, shift)}.${digits.slice(shift)}`;
  return `${negative ? "-" : ""}${plain}`;
}

/** What one share of a position is worth: a balance's assets over its shares. */
export interface ShareRate {
  assets: bigint;
  shares: bigint;
  /** The position's share decimals, for when no rate is known. */
  shareDecimals?: number;
}

/**
 * Shares of a position as its token, "0.37 USDC", at the balance's rate; an idle position's
 * shares are its token units, one for one (`SealPool`). Only when neither is known, its shares,
 * still at six places.
 */
export function positionSharesText(
  position: { symbol: string; decimals: number; mode?: string },
  shares: bigint,
  rate: ShareRate | undefined,
  rounding: AmountRounding = "down",
): string {
  if (rate?.shares)
    return tokenAmountText(
      divide(shares * rate.assets, rate.shares, rounding),
      position.decimals,
      position.symbol,
      rounding,
    );
  if (position.mode === "idle")
    return tokenAmountText(
      shares,
      position.decimals,
      position.symbol,
      rounding,
    );
  return `${formatTokenAmount(shares, rate?.shareDecimals ?? position.decimals + 6, rounding)} ${position.symbol} shares`;
}

/**
 * Shares of a position in its token's units, at the balance's rate (`positionSharesText`'s
 * figure, unrounded for display); an idle position's one for one. Undefined when neither is
 * known.
 */
export function positionShareUnits(
  position: { mode?: string },
  shares: bigint,
  rate: ShareRate | undefined,
  rounding: AmountRounding = "down",
): bigint | undefined {
  if (rate?.shares) return divide(shares * rate.assets, rate.shares, rounding);
  if (position.mode === "idle") return shares;
  return undefined;
}

const divide = (value: bigint, by: bigint, rounding: AmountRounding) => {
  const quotient = value / by;
  const rest = value % by;
  if (rest === 0n || rounding === "down") return quotient;
  return rounding === "up" || rest * 2n >= by ? quotient + 1n : quotient;
};

/**
 * A recorded amount line ("1993.94160452007 USDC shares") with every number in it cut to six
 * decimal places and grouped: for text saved before amounts were formatted, which can't be
 * valued again.
 */
export function capAmountText(text: string): string {
  return text.replace(/\d[\d,]*\.\d{7,}/g, (number) => {
    const [whole, fraction] = number.replace(/,/g, "").split(".");
    return formatTokenAmount(BigInt(whole + fraction), fraction.length);
  });
}
