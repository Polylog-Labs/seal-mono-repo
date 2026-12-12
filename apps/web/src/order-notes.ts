import { InsufficientSharesError, pickInputs } from "@seal-pool/sdk/stark";
import type { SealAccountWallet } from "./seal-account";

type FreeNote = ReturnType<SealAccountWallet["freeNotes"]>[number];

/** Holding more than 1% beyond the order is worth a split. */
export const worthSplitting = (held: bigint, order: bigint) =>
  (held - order) * 100n > held;

/** What the SDK would spend without naming inputs. A fragmented or
 * insufficient balance cannot fund this action in one proof. */
export function spendNotes(notes: readonly FreeNote[], shares: bigint) {
  if (shares <= 0n) return undefined;
  try {
    const inputs = pickInputs(notes, shares, (n) => n.committed);
    return inputs && named(inputs);
  } catch (error) {
    if (error instanceof InsufficientSharesError) return undefined;
    throw error;
  }
}

function named(inputs: readonly FreeNote[]) {
  return {
    held: inputs.reduce((sum, n) => sum + n.shares, 0n),
    leaves: inputs.map((n) => BigInt(n.cm)),
  };
}

/**
 * An order holds whole notes. Choose a close fit (within 1%) when one
 * exists, then prefer committed inputs as in the SDK. Name the selection
 * so the proof uses the inputs the user reviewed.
 *
 * A recorded RFQ leg can reveal the inputs' nullifiers to the counterparty.
 * Keep them out of published orders. When only those notes cover the sale,
 * the review must include a split and the order uses its exact new note.
 */
export function orderNotes(
  notes: readonly FreeNote[],
  shares: bigint,
  exposed?: ReadonlySet<bigint>,
): { held: bigint; leaves?: bigint[]; resplit?: true } | undefined {
  if (shares <= 0n) return undefined;
  const fresh = exposed?.size
    ? notes.filter((n) => !exposed.has(BigInt(n.cm)))
    : notes;
  const fitting = fresh
    .filter((n) => n.shares >= shares && !worthSplitting(n.shares, shares))
    .sort((a, b) =>
      a.shares < b.shares ? -1 : a.shares > b.shares ? 1 : a.index - b.index,
    );
  if (fitting.length) return named([fitting[0]]);
  const plan = spendNotes(fresh, shares);
  if (plan || fresh.length === notes.length) return plan;
  const any = spendNotes(notes, shares);
  return any && { held: any.held, resplit: true };
}

/** Why a quoted split cannot help this order. A required refresh still needs a fresh note. */
export function splitFeeHold(
  free: readonly FreeNote[],
  plan: { held: bigint; resplit?: boolean },
  order: bigint,
  fee: bigint,
): "split-cost" | "fee" | undefined {
  if (!plan.resplit && fee >= plan.held - order) return "split-cost";
  if (!orderNotes(free, order + fee)) return "fee";
}

/**
 * Whether an order of `shares` is split first, as the order review decides: a limit order whose
 * notes hold more than 1% beyond it, and any order whose only cover is a note a maker saw.
 * False when the notes can't cover it at all.
 */
export function splitsFirst(
  notes: readonly FreeNote[],
  shares: bigint,
  exposed: ReadonlySet<bigint> | undefined,
  market: boolean,
): boolean {
  const plan = orderNotes(notes, shares, exposed);
  if (!plan) return false;
  return (
    plan.resplit === true || (!market && worthSplitting(plan.held, shares))
  );
}

/**
 * The share amounts that need no split, as closed ranges, by `orderNotes` over the notes no
 * maker saw: within 1% under one note's value, or under the two largest together (above the
 * largest alone). A swap may hold more than it sells: anything those notes cover.
 */
function oneProofRanges(
  notes: readonly FreeNote[],
  exposed: ReadonlySet<bigint> | undefined,
  market: boolean,
): [bigint, bigint][] {
  const fresh = notes
    .filter((note) => !exposed?.has(BigInt(note.cm)) && note.shares > 0n)
    .map((note) => note.shares)
    .sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
  if (!fresh.length) return [];
  const pair = fresh.length > 1 ? fresh[0] + fresh[1] : undefined;
  if (market) return [[1n, pair ?? fresh[0]]];
  const within = (value: bigint): [bigint, bigint] => [
    value - value / 100n,
    value,
  ];
  const ranges = fresh.map(within);
  if (pair !== undefined) {
    const [low, high] = within(pair);
    ranges.push([low > fresh[0] ? low : fresh[0] + 1n, high]);
  }
  return ranges;
}

/**
 * The amount nearest `amount` (token units) that needs no split, so its order runs one private
 * proof, not two: from the free notes, by `oneProofRanges`. The nearest at or below `amount`
 * first; otherwise the nearest above, if `balance` covers it. Never under `minimum`, such as the
 * pair's smallest order. `ratio` converts as the balance does: `assets` worth `shares`. The amount
 * is rounded to as few decimals as keep it inside its range, a little in from the edges so the
 * share price moving between now and the review does not tip it out. Undefined when `amount`
 * already needs no split, or nothing fits.
 */
export function oneProofAmount({
  notes,
  exposed,
  market,
  amount,
  decimals,
  ratio,
  minimum = 0n,
  balance,
}: {
  notes: readonly FreeNote[];
  exposed?: ReadonlySet<bigint>;
  market: boolean;
  amount: bigint;
  decimals: number;
  ratio: { assets: bigint; shares: bigint };
  minimum?: bigint;
  balance?: bigint;
}): bigint | undefined {
  if (amount <= 0n || ratio.assets <= 0n || ratio.shares <= 0n)
    return undefined;
  const toShares = (assets: bigint) => (assets * ratio.shares) / ratio.assets;
  const toAssetsDown = (shares: bigint) =>
    (shares * ratio.assets) / ratio.shares;
  const toAssetsUp = (shares: bigint) =>
    (shares * ratio.assets + ratio.shares - 1n) / ratio.shares;
  if (!splitsFirst(notes, toShares(amount), exposed, market)) return undefined;
  const ranges = oneProofRanges(notes, exposed, market)
    .map(([low, high]) => {
      // An eighth of the range in from its low edge, and a ten-thousandth in from its high one.
      const margin = (high - low) / 8n;
      return [
        toAssetsUp(low + margin),
        toAssetsDown(high - high / 10_000n),
      ] as const;
    })
    .filter(([low, high]) => low <= high && high >= minimum && high > 0n);
  const round = (
    value: bigint,
    [low, high]: readonly [bigint, bigint],
    up: boolean,
  ) => {
    for (let places = Math.min(2, decimals); places <= decimals; places++) {
      const step = 10n ** BigInt(decimals - places);
      const rounded = up
        ? ((value + step - 1n) / step) * step
        : (value / step) * step;
      if (rounded >= low && rounded <= high) return rounded;
    }
    return value;
  };
  const below = ranges
    .filter(([, high]) => high <= amount)
    .sort(([, a], [, b]) => (a > b ? -1 : a < b ? 1 : 0))[0];
  const above = ranges
    .filter(
      ([low]) => low > amount && (balance === undefined || low <= balance),
    )
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))[0];
  const chosen =
    below && below[1] >= minimum
      ? round(
          below[1],
          [below[0] > minimum ? below[0] : minimum, below[1]],
          false,
        )
      : above
        ? round(above[0] > minimum ? above[0] : minimum, above, true)
        : undefined;
  // The same rule the review applies, on the amount offered.
  return chosen !== undefined &&
    chosen >= minimum &&
    (balance === undefined || chosen <= balance) &&
    !splitsFirst(notes, toShares(chosen), exposed, market)
    ? chosen
    : undefined;
}
