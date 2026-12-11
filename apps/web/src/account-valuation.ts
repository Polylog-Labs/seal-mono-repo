import { ASSETS, type TokenSymbol } from "./assets";
import type { UsdPrices } from "./market-data";
import { units } from "./math";
import type { CompleteValuation } from "./portfolio-valuation";

/**
 * The account's last live valuation, kept in the account file itself (`AccountVault.lastValuation`,
 * encrypted with it), so it travels with every backup, restore and device. The Overview's first
 * paint shows it as the last known balance in USD, with the Syncing badge, until prices and the
 * sync bring the live figure. It is a display estimate, like `balanceCache`: kept out of the
 * account's history (`accountDocument`), so writing it never adds a revision and never makes a
 * backup outdated; it rides along with the next real one.
 */
export interface SavedValuation {
  /** When it was valued. Copies of the account merge by it: the newest wins. */
  savedAt: number;
  /** The deployment it valued: another deployment's figures are never shown. */
  chainId: number;
  deploymentId: string;
  totalUsd: number;
  /** Weighted net APR and APY, and the yield per day in USD, as they were. */
  apr: number;
  apy: number;
  dailyUsd: number;
  /** Each held position as valued. */
  assets: SavedValuationAsset[];
}
export interface SavedValuationAsset {
  position: string;
  symbol: TokenSymbol;
  /** The amount held when valued, in the asset's own units. */
  amount: bigint;
  /** The USD price it was valued at. */
  usdPrice: number;
  valueUsd: number;
  /** The position's rate then (null while none was read). */
  apr: number | null;
}

type Deployment = { chainId: number; deploymentId: string };
/** What the valuation needs to know of each position. */
export type ValuationPosition = {
  id: string;
  symbol: string;
  decimals: number;
};

const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
const MAX_ASSETS = 64;

/** A saved valuation as read from an account file, or undefined when it doesn't hold together. */
export function readSavedValuation(value: unknown): SavedValuation | undefined {
  const v = value as SavedValuation | undefined;
  if (
    !v ||
    typeof v !== "object" ||
    !finite(v.savedAt) ||
    v.savedAt <= 0 ||
    !Number.isSafeInteger(v.chainId) ||
    typeof v.deploymentId !== "string" ||
    !finite(v.totalUsd) ||
    v.totalUsd < 0 ||
    !finite(v.apr) ||
    !finite(v.apy) ||
    !finite(v.dailyUsd) ||
    !Array.isArray(v.assets) ||
    v.assets.length > MAX_ASSETS
  )
    return undefined;
  const assets: SavedValuationAsset[] = [];
  for (const a of v.assets) {
    if (
      !a ||
      typeof a.position !== "string" ||
      typeof a.symbol !== "string" ||
      !Object.hasOwn(ASSETS, a.symbol) ||
      typeof a.amount !== "bigint" ||
      a.amount < 0n ||
      !finite(a.usdPrice) ||
      a.usdPrice <= 0 ||
      !finite(a.valueUsd) ||
      a.valueUsd < 0 ||
      !(a.apr === null || (finite(a.apr) && a.apr >= 0))
    )
      return undefined;
    assets.push({
      position: a.position,
      symbol: a.symbol,
      amount: a.amount,
      usdPrice: a.usdPrice,
      valueUsd: a.valueUsd,
      apr: a.apr,
    });
  }
  return {
    savedAt: v.savedAt,
    chainId: v.chainId,
    deploymentId: v.deploymentId,
    totalUsd: v.totalUsd,
    apr: v.apr,
    apy: v.apy,
    dailyUsd: v.dailyUsd,
    assets,
  };
}

/** Copies of the account merge their valuations: the newest wins. */
export function mergeSavedValuations(
  a: SavedValuation | undefined,
  b: SavedValuation | undefined,
) {
  const left = readSavedValuation(a);
  const right = readSavedValuation(b);
  if (!left || !right) return left ?? right;
  return right.savedAt > left.savedAt ? right : left;
}

/** A live valuation, as the account file keeps it. */
export function toSavedValuation(
  valuation: CompleteValuation,
  positions: readonly ValuationPosition[],
  deployment: Deployment,
  savedAt = Date.now(),
): SavedValuation {
  const assets: SavedValuationAsset[] = [];
  for (const [position, amount] of Object.entries(valuation.amounts ?? {})) {
    const meta = positions.find(
      (p) => p.id.toLowerCase() === position.toLowerCase(),
    );
    const quote = meta && valuation.quotes[meta.symbol as TokenSymbol];
    if (!meta || !quote || amount <= 0n) continue;
    assets.push({
      position,
      symbol: meta.symbol as TokenSymbol,
      amount,
      usdPrice: quote.usd,
      valueUsd: units(amount, meta.decimals) * quote.usd,
      apr: valuation.rates[position] ?? null,
    });
  }
  return {
    savedAt,
    chainId: deployment.chainId,
    deploymentId: deployment.deploymentId,
    totalUsd: valuation.totalUsd,
    apr: valuation.weightedApr,
    apy: valuation.weightedApy,
    dailyUsd: valuation.dailyYieldUsd,
    assets,
  };
}

/** The account file's valuation as `portfolioValuation`'s `last`: its prices, rates and figures. */
export function fromSavedValuation(
  value: unknown,
  account: string,
  deployment: Deployment,
): CompleteValuation | undefined {
  const saved = readSavedValuation(value);
  if (
    !saved ||
    !account ||
    saved.chainId !== deployment.chainId ||
    saved.deploymentId !== deployment.deploymentId
  )
    return undefined;
  const quotes: UsdPrices = {};
  const rates: Record<string, number> = {};
  const amounts: Record<string, bigint> = {};
  for (const asset of saved.assets) {
    // Its price as of then, whatever its age: it values the last known balance, never a trade.
    quotes[asset.symbol] = { usd: asset.usdPrice, updatedAt: saved.savedAt };
    if (asset.apr !== null) rates[asset.position] = asset.apr;
    amounts[asset.position] = asset.amount;
  }
  return {
    account,
    savedAt: saved.savedAt,
    totalUsd: saved.totalUsd,
    weightedApr: saved.apr,
    weightedApy: saved.apy,
    dailyYieldUsd: saved.dailyUsd,
    quotes,
    rates,
    amounts,
  };
}

/** A meaningful move of the total: more than half a percent. */
export const VALUATION_MOVE = 0.005;
/** An unchanged-looking valuation is still written this often, so its prices stay recent. */
export const VALUATION_REFRESH_MS = 10 * 60_000;

const amountsKey = (saved: SavedValuation) =>
  saved.assets
    .map((a) => `${a.position.toLowerCase()}:${a.amount}`)
    .sort()
    .join(",");

/**
 * Whether a new live valuation is worth writing to the account file: none was written yet (or for
 * another deployment), the balances changed, the total moved by more than VALUATION_MOVE, or
 * VALUATION_REFRESH_MS passed with anything different. Otherwise the file keeps the last one.
 */
export function valuationWriteDue(
  stored: SavedValuation | undefined,
  next: SavedValuation,
  now = Date.now(),
) {
  const saved = readSavedValuation(stored);
  if (
    !saved ||
    saved.chainId !== next.chainId ||
    saved.deploymentId !== next.deploymentId
  )
    return true;
  if (amountsKey(saved) !== amountsKey(next)) return true;
  const base = Math.max(saved.totalUsd, 0.01);
  if (Math.abs(next.totalUsd - saved.totalUsd) / base > VALUATION_MOVE)
    return true;
  if (now - saved.savedAt < VALUATION_REFRESH_MS) return false;
  return (
    next.totalUsd !== saved.totalUsd ||
    next.apy !== saved.apy ||
    next.assets.some(
      (a) =>
        saved.assets.find((s) => s.position === a.position)?.usdPrice !==
        a.usdPrice,
    )
  );
}
