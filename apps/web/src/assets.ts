// Display policy and local deployment defaults. Live rates and fees come from the pool.
import { commify } from "./number-format";
import { formatTokenAmount, formatTokenNumber } from "./token-amount";
export const ASSETS = {
  USDC: { name: "USD Coin", decimals: 6, mode: "aave", unit: "$", usd: true },
  USDT: { name: "Tether USD", decimals: 6, mode: "aave", unit: "₮", usd: true },
  // The hash-based pool holds ETH itself (its positions' token is the zero address).
  ETH: { name: "Ether", decimals: 18, mode: "aave", unit: "Ξ", usd: false },
  WETH: {
    name: "Wrapped Ether",
    decimals: 18,
    mode: "aave",
    unit: "Ξ",
    usd: false,
  },
  DAI: { name: "Dai", decimals: 18, mode: "aave", unit: "$", usd: true },
  EURC: { name: "Euro Coin", decimals: 6, mode: "aave", unit: "€", usd: false },
  PYUSD: {
    name: "PayPal USD",
    decimals: 6,
    mode: "aave",
    unit: "$",
    usd: true,
  },
  wstETH: {
    name: "Wrapped staked Ether",
    decimals: 18,
    mode: "aave",
    unit: "Ξ",
    usd: false,
  },
  // Freezable by its issuer: Aave only, never idle (deployments/LISTING.md).
  XAUT: {
    name: "Tether Gold",
    decimals: 6,
    mode: "aave",
    unit: "Au",
    usd: false,
  },
  WBTC: {
    name: "Wrapped Bitcoin",
    decimals: 8,
    mode: "aave",
    unit: "₿",
    usd: false,
  },
} as const;

export type AssetMode = "aave" | "idle";
export type TokenSymbol = keyof typeof ASSETS;
/**
 * Tokens listed in both modes: an idle twin beside the Aave position. Only tokens no issuer can
 * freeze get one, since an idle vault holds the tokens itself (deployments/LISTING.md).
 */
export const IDLE_TWINS: ReadonlySet<TokenSymbol> = new Set([
  "ETH",
  "WETH",
  "WBTC",
  "wstETH",
]);
export const isUsdStable = (symbol: string) =>
  Object.hasOwn(ASSETS, symbol) && ASSETS[symbol as TokenSymbol].usd;
export const assetMode = (token: { symbol: TokenSymbol; mode?: AssetMode }) =>
  token.mode ?? ASSETS[token.symbol].mode;
export const isIdle = (
  token: TokenSymbol | { symbol: TokenSymbol; mode?: AssetMode },
) =>
  typeof token === "string"
    ? (ASSETS[token].mode as AssetMode) === "idle"
    : assetMode(token) === "idle";
export function supportsAssetMode(symbol: TokenSymbol, mode: AssetMode) {
  return (
    mode === ASSETS[symbol].mode || (mode === "idle" && IDLE_TWINS.has(symbol))
  );
}
export function assertAssetPolicy(
  symbol: TokenSymbol,
  mode: number,
  feeBPS: number,
  apr: number | null,
  expectedMode: AssetMode = ASSETS[symbol].mode,
) {
  const idle = expectedMode === "idle";
  if (
    !supportsAssetMode(symbol, expectedMode) ||
    mode !== { aave: 0, idle: 1 }[expectedMode] ||
    !Number.isInteger(feeBPS) ||
    feeBPS < 0 ||
    feeBPS > 1000 ||
    (apr !== null && (!Number.isFinite(apr) || apr < 0)) ||
    (idle && (feeBPS !== 0 || apr !== 0))
  )
    throw new Error(`Invalid onchain asset policy for ${symbol}`);
}
const assetCurrencyFormats = {
  USD: new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }),
  EUR: new Intl.NumberFormat("en-US", { style: "currency", currency: "EUR" }),
};
/**
 * A balance or an amount the person holds: stablecoins as money, down to the cent; any other
 * token as every amount shows (`token-amount.ts`), at most six decimals, down.
 */
export function formatAssetUnits(value: number, symbol: TokenSymbol) {
  if (isUsdStable(symbol) || symbol === "EURC")
    return assetCurrencyFormats[symbol === "EURC" ? "EUR" : "USD"].format(
      // Through the shortest decimal form, so $1.13 stays $1.13.
      Math.trunc(Number((value * 100).toPrecision(15))) / 100,
    );
  return `${formatTokenNumber(value, symbol, "down")} ${symbol}`;
}
/** Tokens shown as money: the dollar stablecoins and EURC. */
const isMoney = (symbol: string) => isUsdStable(symbol) || symbol === "EURC";
/** A written amount's digits ("1,993", "941604") to the cent, down; below a cent, "< 0.01". */
function toCents(whole: string, fraction = "") {
  const cents = fraction.padEnd(2, "0").slice(0, 2);
  const units = commify(whole.replace(/,/g, ""));
  return units === "0" && cents === "00" && /[1-9]/.test(fraction)
    ? "< 0.01"
    : `${units}.${cents}`;
}
/**
 * An amount line with each stablecoin's amount to the cent, down: "300.022558 USDT" reads
 * "300.02 USDT", and dust "< 0.01 USDT". Any other token's amount, and an amount in shares,
 * stays as written. For a summary; the amount's own page keeps every decimal shown.
 */
export function stableCentsText(text: string): string {
  return text.replace(
    /(?:< )?(\d[\d,]*)(?:\.(\d+))?(?= (\w+)\b(?! shares))/g,
    (amount, whole: string, fraction: string | undefined, symbol: string) =>
      isMoney(symbol) ? toCents(whole, fraction) : amount,
  );
}
/**
 * Token units as a notice says them: a stablecoin's to the cent, down ("298.93"), as
 * `stableCentsText`; any other token's as every amount shows (`formatTokenAmount`).
 */
export function stableCentsAmount(
  units: bigint,
  decimals: number,
  symbol: string,
): string {
  const text = formatTokenAmount(units, decimals, symbol, "down");
  if (!isMoney(symbol)) return text;
  const [whole, fraction] = text.replace("< ", "").split(".");
  return toCents(whole, fraction);
}
