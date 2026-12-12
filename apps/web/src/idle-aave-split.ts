/**
 * Where an account's money sits: per asset, how much is idle in the pool and how much is supplied
 * to Aave, each with its USD value, and both totals. It reads the balances and USD values the
 * overview already holds (its total balance's own figures), so the two totals add up to it.
 */

/** One of the account's positions, as the overview values it. */
export interface SplitPosition {
  symbol: string;
  decimals: number;
  mode: "idle" | "aave";
  /** Its balance, in token units. */
  assets: bigint;
  /** Its USD value; undefined while it has no price. */
  valueUsd?: number;
}

export interface SplitRow {
  symbol: string;
  decimals: number;
  /** Token units idle in the pool. */
  idle: bigint;
  /** Token units supplied to Aave. */
  aave: bigint;
  /** USD of each side; undefined while that side holds something without a price. */
  idleUsd?: number;
  aaveUsd?: number;
}

export interface IdleAaveSplit {
  /** Assets that hold anything, in the order their positions came. */
  rows: SplitRow[];
  /** USD idle and in Aave, over the priced sides. */
  idleUsd: number;
  aaveUsd: number;
  /** Every side that holds something has a price: the totals are the whole. */
  complete: boolean;
}

export function idleAaveSplit(
  positions: readonly SplitPosition[],
): IdleAaveSplit {
  const rows = new Map<string, SplitRow>();
  for (const position of positions) {
    const row = rows.get(position.symbol) ?? {
      symbol: position.symbol,
      decimals: position.decimals,
      idle: 0n,
      aave: 0n,
      idleUsd: 0,
      aaveUsd: 0,
    };
    rows.set(position.symbol, row);
    if (position.assets <= 0n) continue;
    const side = position.mode === "idle" ? "idle" : "aave";
    const usd = side === "idle" ? "idleUsd" : "aaveUsd";
    row[side] += position.assets;
    const value = position.valueUsd;
    row[usd] =
      row[usd] === undefined || value === undefined || !Number.isFinite(value)
        ? undefined
        : row[usd] + value;
  }
  const held = [...rows.values()].filter((row) => row.idle || row.aave);
  let complete = true;
  const total = (side: "idleUsd" | "aaveUsd") =>
    held.reduce((sum, row) => {
      const value = row[side];
      if (value === undefined) complete = false;
      return sum + (value ?? 0);
    }, 0);
  return {
    rows: held,
    idleUsd: total("idleUsd"),
    aaveUsd: total("aaveUsd"),
    complete,
  };
}
