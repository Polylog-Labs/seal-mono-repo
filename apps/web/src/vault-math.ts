/** Convert shares locally using the public pool totals at a single block. The RPC
 * sees the same reads for every account, regardless of the amount being valued. */
import { en } from "../../shared/i18n/core";
import type { BlockTag, Provider } from "ethers";
import { AAVE_VIRTUAL_SHARES, readPositionTotals } from "@seal-pool/sdk/stark";

export const VIRTUAL_SHARES = AAVE_VIRTUAL_SHARES;

export interface VaultTotals {
  /** Assets backing this position. */
  totalAssets: bigint;
  /** Outstanding shares of this position. */
  totalSupply: bigint;
  /** Shares available for redemption. */
  poolShares: bigint;
  /** One for idle positions or VIRTUAL_SHARES for Aave. */
  virtualShares?: bigint;
}

type Rounding = "floor" | "ceil";
/** OpenZeppelin `Math.mulDiv` in exact integer arithmetic. */
export function mulDiv(x: bigint, y: bigint, d: bigint, rounding: Rounding) {
  if (d === 0n) throw new RangeError("Division by zero");
  const product = x * y;
  const quotient = product / d;
  return rounding === "ceil" && product % d !== 0n ? quotient + 1n : quotient;
}
type Supply = Pick<
  VaultTotals,
  "totalAssets" | "totalSupply" | "virtualShares"
>;
const virtual = (t: Supply) => t.virtualShares ?? VIRTUAL_SHARES;
export const convertToShares = (
  t: Supply,
  assets: bigint,
  rounding: Rounding = "floor",
) => mulDiv(assets, t.totalSupply + virtual(t), t.totalAssets + 1n, rounding);
export const convertToAssets = (
  t: Supply,
  shares: bigint,
  rounding: Rounding = "floor",
) => mulDiv(shares, t.totalAssets + 1n, t.totalSupply + virtual(t), rounding);

/** The vault's (and the pool's) `previewDeposit`: shares `assets` mint now. */
export const vaultPreviewDeposit = (t: VaultTotals, assets: bigint) =>
  convertToShares(t, assets, "floor");
/** The vault's `previewWithdraw`: shares that pay out `assets` now. */
export const vaultPreviewWithdraw = (t: VaultTotals, assets: bigint) =>
  convertToShares(t, assets, "ceil");
/** The vault's `previewMint`: assets that mint `shares` now. */
export const vaultPreviewMint = (t: VaultTotals, shares: bigint) =>
  convertToAssets(t, shares, "ceil");

/** The pool asked to redeem more shares than the position holds (`SharesOutOfRange`). */
export class SharesOutOfRangeError extends Error {
  constructor(
    readonly shares: bigint,
    readonly limit: bigint,
  ) {
    super(
      en("This amount exceeds the shares the pool holds in this position."),
    );
    this.name = "SharesOutOfRangeError";
  }
}
/** The pool's `previewRedeem`: assets `shares` release now, before any executor fee. */
export function poolPreviewRedeem(t: VaultTotals, shares: bigint) {
  if (shares < 0n) throw new RangeError("Negative shares");
  if (shares > t.poolShares)
    throw new SharesOutOfRangeError(shares, t.poolShares);
  return shares === 0n ? 0n : convertToAssets(t, shares, "floor");
}

/** The RPC reports an Aave balance the pool can't have. */
export class FalseRateError extends Error {
  constructor() {
    super(
      en(
        "Your RPC reports an Aave balance that can’t be right. Choose another RPC in Settings, then try again.",
      ),
    );
    this.name = "FalseRateError";
  }
}
/**
 * Totals that turn a typed amount into shares. The review shows the amount, so a balance reported
 * too low would spend more shares than it says. A share is worth one `1 / virtualShares` unit at
 * launch and only gains from there: yield adds to the balance and rounding favours the pool. Below
 * that the RPC is wrong. A thousandth, and a thousand units for a nearly empty position, allow for
 * Aave's rounding.
 */
async function sharePrice(source: VaultSource, position: string, at?: At) {
  const t = await vaultTotals(source, position, at?.blockTag);
  if (
    (t.totalAssets + 1_000n) * virtual(t) * 1000n <
    (t.totalSupply + virtual(t)) * 999n
  )
    throw new FalseRateError();
  return t;
}

type VaultSource =
  | { provider: Provider; pool: string }
  | { options: { provider: Provider; pool: string } };
const reader = (source: VaultSource) =>
  "options" in source ? source.options : source;

/** Totals read for "latest" are reused this long; those at a block, until evicted. */
const LATEST_MS = 4_000;
const LIMIT = 500;
const cache = new WeakMap<
  object,
  Map<string, { at: number; totals: Promise<VaultTotals> }>
>();

/**
 * One position's public totals at one pinned block: `blockTag`, or the latest block number read
 * first. The same reads for every client, whatever its balance: no amount of this account's goes
 * to the node.
 */
export function vaultTotals(
  source: VaultSource,
  position: string,
  blockTag?: BlockTag,
): Promise<VaultTotals> {
  const { provider, pool } = reader(source);
  let entries = cache.get(provider);
  if (!entries) cache.set(provider, (entries = new Map()));
  const latest = blockTag === undefined || blockTag === "latest";
  const key = `${pool.toLowerCase()}:${position.toLowerCase()}:${String(blockTag ?? "latest")}`;
  const hit = entries.get(key);
  if (hit && (!latest || Date.now() - hit.at <= LATEST_MS)) return hit.totals;
  const totals = readPositionTotals(provider, pool, position, blockTag);
  if (entries.size >= LIMIT) entries.clear();
  entries.set(key, { at: Date.now(), totals });
  // A failed read is tried again next time.
  totals.catch(() => entries!.delete(key));
  return totals;
}

/** What a hash-based position holds in all, in its token, from the pool's public totals. */
export async function sealPositionAssets(
  provider: Provider,
  pool: string,
  position: string,
  blockTag?: BlockTag,
) {
  return (await readPositionTotals(provider, pool, position, blockTag))
    .totalAssets;
}

type At = { blockTag?: BlockTag } | undefined;

/** `pool.previewRedeem(position, shares)`, computed here. */
export async function previewRedeem(
  source: VaultSource,
  position: string,
  shares: bigint,
  at?: At,
): Promise<bigint> {
  return poolPreviewRedeem(
    await vaultTotals(source, position, at?.blockTag),
    shares,
  );
}
/** `pool.previewDeposit(position, assets)` and `pool.previewSharesForAssets`, computed here. */
export async function previewDeposit(
  source: VaultSource,
  position: string,
  assets: bigint,
  at?: At,
): Promise<bigint> {
  return vaultPreviewDeposit(await sharePrice(source, position, at), assets);
}
/** The vault's `previewWithdraw(assets)`, computed here. */
export async function previewWithdraw(
  source: VaultSource,
  position: string,
  assets: bigint,
  at?: At,
): Promise<bigint> {
  return vaultPreviewWithdraw(await sharePrice(source, position, at), assets);
}
