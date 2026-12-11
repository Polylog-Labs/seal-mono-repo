/**
 * Which notes an action spends (docs/hash-based/SPEC.md §2, §6): a transact proof spends at most
 * two notes of one position, and a consolidation merges at most eight ordinary notes of one key
 * and one position into one. seal-cli's rule (`Wallet::pick`, `Wallet::inputs_for`):
 * - the smallest note that holds the amount alone, else the two largest when they do;
 * - otherwise consolidate the largest eight first, and pick again.
 */

/** The transact circuit's inputs (`TransactAir<N_IN = 2, …>`). */
export const MAX_TRANSACT_INPUTS = 2;
/** The consolidation circuit's inputs (`ConsolidateAir<N_IN = 8, …>`). */
export const MAX_CONSOLIDATE_INPUTS = 8;

export interface Spendable {
  shares: bigint;
  /** Leaf index: the tie-break, older first. */
  index: number;
}

/**
 * The notes `named` by commitment, in order, from `notes`. Two deposits through one deposit
 * address with the same amount make the same commitment at two leaves: separate notes, told apart
 * by leaf index (their nullifiers differ). Each name takes a copy not yet taken.
 */
export function namedNotes<T extends Spendable & { cm: string }>(
  notes: readonly T[],
  named: readonly string[],
): T[] {
  const taken = new Set<number>();
  return named.map((cm) => {
    const n = notes.find(
      (x) => x.cm === cm.toLowerCase() && !taken.has(x.index),
    );
    if (!n) throw new Error(`Note ${cm} is not spendable`);
    taken.add(n.index);
    return n;
  });
}

/** Largest first; among equal notes, the older first. */
export function bySize<T extends Spendable>(notes: readonly T[]): T[] {
  return [...notes].sort((a, b) =>
    a.shares === b.shares ? a.index - b.index : a.shares > b.shares ? -1 : 1,
  );
}

export class InsufficientSharesError extends Error {
  override name = "InsufficientSharesError";
  constructor(
    readonly available: bigint,
    readonly wanted: bigint,
  ) {
    super(
      `This position holds ${available} spendable shares, fewer than ${wanted}`,
    );
  }
}

/**
 * One or two notes holding at least `shares`: the smallest note that does, else the two largest.
 * Undefined when only more notes together hold it (consolidate first).
 */
export function pickInputs<T extends Spendable>(
  notes: readonly T[],
  shares: bigint,
): T[] | undefined {
  const sorted = bySize(notes.filter((n) => n.shares > 0n));
  const total = sorted.reduce((sum, n) => sum + n.shares, 0n);
  if (total < shares) throw new InsufficientSharesError(total, shares);
  for (let i = sorted.length - 1; i >= 0; i--)
    if (sorted[i].shares >= shares) return [sorted[i]];
  if (sorted.length >= 2 && sorted[0].shares + sorted[1].shares >= shares)
    return sorted.slice(0, 2);
  return undefined;
}

/** A spend's plan: the consolidations to run first, in order, then the inputs. */
export interface SpendPlan<T extends Spendable> {
  /** Each step merges up to eight notes; a later step may merge an earlier step's output. */
  consolidations: (T | MergedNote)[][];
  /** The transact inputs, known when no consolidation runs first. */
  inputs?: T[];
}
/** A note a planned consolidation makes. */
export interface MergedNote extends Spendable {
  merged: true;
}

/**
 * The plan seal-cli follows for `shares` of one position: consolidate the largest eight notes
 * while no one or two notes hold the amount. Consolidations never cover more notes than needed.
 */
export function planSpend<T extends Spendable>(
  notes: readonly T[],
  shares: bigint,
): SpendPlan<T> {
  const direct = pickInputs(notes, shares);
  if (direct) return { consolidations: [], inputs: direct };
  let pool: (T | MergedNote)[] = bySize(notes.filter((n) => n.shares > 0n));
  const consolidations: (T | MergedNote)[][] = [];
  let next = Number.MAX_SAFE_INTEGER;
  for (;;) {
    const take = pool.slice(0, MAX_CONSOLIDATE_INPUTS);
    consolidations.push(take);
    const merged: MergedNote = {
      merged: true,
      shares: take.reduce((sum, n) => sum + n.shares, 0n),
      index: next--,
    };
    pool = bySize([merged, ...pool.slice(take.length)]);
    if (pickInputs(pool, shares)) return { consolidations };
  }
}

/** How many consolidations merge `count` notes into one. */
export function consolidationSteps(count: number): number {
  if (count <= 1) return 0;
  let steps = 0;
  while (count > 1) {
    const take = Math.min(count, MAX_CONSOLIDATE_INPUTS);
    count = count - take + 1;
    steps++;
  }
  return steps;
}
