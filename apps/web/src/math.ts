import { ASSETS, formatAssetUnits, type TokenSymbol } from "./assets";
const YEAR = 365 * 24 * 60 * 60;
export const MAX_EXTRAPOLATION_SECONDS = 30;
const moneyFormats = new Map<number, Intl.NumberFormat>();
export const money = (value: number, digits = 2) => {
  let format = moneyFormats.get(digits);
  if (!format) {
    format = new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
    moneyFormats.set(digits, format);
  }
  return format.format(value);
};
export const units = (value: bigint, decimals = 6) =>
  Number(value) / 10 ** decimals;
export const netApr = (apr: number, feeBPS: number) =>
  apr * (1 - feeBPS / 10000);
export const apyFromApr = (apr: number) => Math.expm1(apr);
/** Time for the amount that remains invested to earn the quoted fee, using
 * the same constant-rate compounding assumption as the growth projection. */
export function feeRecoveryDays(
  principal: number,
  fee: number,
  afterFeeApr: number,
): number | undefined {
  if (
    ![principal, fee, afterFeeApr].every(Number.isFinite) ||
    principal <= 0 ||
    fee <= 0 ||
    afterFeeApr <= 0
  )
    return undefined;
  const days = (365 * Math.log1p(fee / principal)) / afterFeeApr;
  return Number.isFinite(days) && days > 0 ? days : undefined;
}
export function extrapolate(
  confirmed: number,
  apr: number,
  ageSeconds: number,
  maxSeconds = MAX_EXTRAPOLATION_SECONDS,
): number {
  if (
    !Number.isFinite(confirmed) ||
    !Number.isFinite(apr) ||
    !Number.isFinite(ageSeconds) ||
    confirmed <= 0
  )
    return Math.max(0, confirmed || 0);
  return (
    confirmed *
    (1 + (apr * Math.min(maxSeconds, Math.max(0, ageSeconds))) / YEAR)
  );
}
export function forecast(
  principal: number,
  apr: number,
  years: number,
  monthly = 0,
  positions?: { principal: number; apr: number }[],
): { balance: number; contributed: number; interest: number } {
  if (positions?.length && principal > 0) {
    // Each holding earns its own rate. Custody balances stay flat; additions
    // follow today's USD allocation. Market price changes are not forecast.
    const balance = positions.reduce(
      (sum, position) =>
        sum +
        forecast(
          position.principal,
          position.apr,
          years,
          (monthly * position.principal) / principal,
        ).balance,
      0,
    );
    const contributed = principal + monthly * Math.floor(years * 12 + 1e-9);
    return { balance, contributed, interest: balance - contributed };
  }
  const months = Math.floor(years * 12 + 1e-9);
  const monthlyRate = Math.expm1(apr / 12);
  const balance =
    principal * Math.exp(apr * years) +
    (monthlyRate === 0
      ? monthly * months
      : ((monthly * Math.expm1((apr * months) / 12)) / monthlyRate) *
        Math.exp(apr * (years - months / 12)));
  return {
    balance,
    contributed: principal + monthly * months,
    interest: balance - principal - monthly * months,
  };
}
/**
 * What a number field keeps of what was typed or pasted: digits and one decimal point, as text
 * (never pass token amounts through Number). A lone comma is the decimal point of keyboards
 * without one; beside a point, or more than once, commas group thousands ("1,234.56") and are
 * dropped. ".5" becomes "0.5".
 */
export function normalizeAmountInput(input: string): string {
  const decimalComma = input.split(",").length === 2 && !input.includes(".");
  const text = (decimalComma ? input.replace(",", ".") : input).replace(
    /[^\d.]/g,
    "",
  );
  const point = text.indexOf(".");
  if (point < 0) return text;
  const clean =
    text.slice(0, point + 1) + text.slice(point + 1).replace(/\./g, "");
  return clean.startsWith(".") ? `0${clean}` : clean;
}
export function parseAmount(input: string, decimals = 6): bigint {
  if (
    !Number.isInteger(decimals) ||
    decimals < 0 ||
    decimals > 18 ||
    !new RegExp(`^\\d+(\\.\\d{1,${Math.max(1, decimals)}})?$`).test(input) ||
    (decimals === 0 && input.includes(".")) ||
    input.length > 60
  )
    throw new Error(
      `Enter an amount greater than zero, with up to ${decimals} decimal places.`,
    );
  const [whole, fraction = ""] = input.split(".");
  const amount =
    BigInt(whole) * 10n ** BigInt(decimals) +
    BigInt(fraction.padEnd(decimals, "0"));
  if (amount <= 0n) throw new Error("Enter an amount greater than zero.");
  return amount;
}

export function assetAmount(value: bigint, symbol: string, decimals: number) {
  if (Object.hasOwn(ASSETS, symbol))
    return formatAssetUnits(units(value, decimals), symbol as TokenSymbol);
  return `${units(value, decimals)} ${symbol}`;
}
