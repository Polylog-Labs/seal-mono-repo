import { isUsdStable } from "./assets";
import { commify } from "./number-format";

/**
 * How every token amount is shown: thousands grouped, trailing zeros dropped, at most six
 * decimal places, a dollar stablecoin's at most three (`amountPlaces`), and "< 0.001" for a
 * non-zero amount below the smallest one shown, whichever way it rounds. Display only: inputs,
 * Max and every amount proved or sent keep exact units, and a review keeps them in a tooltip.
 *
 * Every caller says how it rounds, by what the amount is to the person, so the display never
 * promises more than the chain gives: down for what they can spend or are guaranteed (an
 * available balance, a minimum), up for what they pay (fees, costs), nearest for anything else
 * (amounts sent or received, swap sides, links, receipts, activity).
 */
export type AmountRounding = "down" | "up" | "nearest";

/** The most decimal places any token amount shows. */
export const AMOUNT_PLACES = 6;
/** The most decimal places a dollar stablecoin's amount (USDC, USDT, DAI, PYUSD) shows. */
export const STABLE_PLACES = 3;

/**
 * The decimal places an amount shown in `unit` keeps: a dollar stablecoin's three, any other
 * token's (and any position's shares, "USDC shares") six.
 */
export const amountPlaces = (unit: string) =>
  isUsdStable(unit) ? STABLE_PLACES : AMOUNT_PLACES;

/** Shown for a non-zero amount below the smallest one `places` decimals show: "< 0.001". */
export const dustText = (places: number) => `< 0.${"0".repeat(places - 1)}1`;

/** "1,993.94", "0.000312", "< 0.001": `value` in units of `decimals`, shown in `unit`. */
export function formatTokenAmount(
  value: bigint,
  decimals: number,
  unit: string,
  rounding: AmountRounding,
): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 80)
    throw new RangeError("Invalid token decimals");
  const sign = value < 0n ? "-" : "";
  const magnitude = value < 0n ? -value : value;
  const places = Math.min(decimals, amountPlaces(unit));
  const scale = 10n ** BigInt(decimals - places);
  if (magnitude > 0n && magnitude < scale) return `${sign}${dustText(places)}`;
  const rest = magnitude % scale;
  const kept =
    magnitude / scale +
    (rest === 0n
      ? 0n
      : rounding === "up" || (rounding === "nearest" && rest * 2n >= scale)
        ? 1n
        : 0n);
  const unitScale = 10n ** BigInt(places);
  const fraction = places
    ? (kept % unitScale).toString().padStart(places, "0").replace(/0+$/, "")
    : "";
  return `${sign}${commify((kept / unitScale).toString())}${fraction ? `.${fraction}` : ""}`;
}

/** "0.37 USDC": an amount with its symbol, as `formatTokenAmount` shows it. */
export const tokenAmountText = (
  value: bigint,
  decimals: number,
  symbol: string,
  rounding: AmountRounding,
) => `${formatTokenAmount(value, decimals, symbol, rounding)} ${symbol}`;

/**
 * A JavaScript number of tokens, as `formatTokenAmount` shows it. Read through its shortest
 * decimal form, so 1.13 rounds down to 1.13, not to the binary 1.129999….
 */
export function formatTokenNumber(
  value: number,
  unit: string,
  rounding: AmountRounding,
): string {
  if (!Number.isFinite(value)) return "—";
  const [whole, fraction = ""] = numberDigits(value).split(".");
  const places = Math.min(fraction.length, 20);
  return formatTokenAmount(
    BigInt(`${whole}${fraction.slice(0, places)}`),
    places,
    unit,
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
 * at six places.
 */
export function positionSharesText(
  position: { symbol: string; decimals: number; mode?: string },
  shares: bigint,
  rate: ShareRate | undefined,
  rounding: AmountRounding,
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
  return tokenAmountText(
    shares,
    rate?.shareDecimals ?? position.decimals + 6,
    `${position.symbol} shares`,
    rounding,
  );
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
 * A written decimal ("1993.94160452007", "1,993.9") cut to the places `unit` shows
 * (`amountPlaces`), rounded `rounding`, and grouped; left as written when it already fits.
 */
export function capAmount(
  number: string,
  unit: string,
  rounding: AmountRounding,
): string {
  const match = /^(\d[\d,]*)\.(\d+)$/.exec(number);
  if (!match || match[2].length <= amountPlaces(unit)) return number;
  return formatTokenAmount(
    BigInt(match[1].replace(/,/g, "") + match[2]),
    match[2].length,
    unit,
    rounding,
  );
}

/**
 * A recorded amount line ("1993.94160452007 USDC shares") with each number in it cut as
 * `capAmount` cuts it, for the unit written after it ("USDC", "USDC shares"; none keeps six
 * places): for text saved before amounts were formatted, which can't be valued again.
 */
export function capAmountText(text: string, rounding: AmountRounding): string {
  return text.replace(
    /(< )?(\d[\d,]*\.\d+)(?=( \w+(?: shares)?)?)/g,
    (_, dust: string | undefined, number: string, unit = "") => {
      const cut = capAmount(number, unit.trim(), rounding);
      return dust && !cut.startsWith("<") ? `< ${cut}` : cut;
    },
  );
}
