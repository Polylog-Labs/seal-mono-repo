import { en, plural, t } from "../../shared/i18n/core";

/**
 * The Transfers page's notes card: each position's notes, and whether combining them is worth it.
 *
 * A balance is held as notes, like bills in a wallet. One send, swap or withdrawal spends at most
 * two notes of a position (the `small1`/`small2` proofs), so a position with more than two free
 * notes can't be used all at once. Combining merges one position's notes into one: each step is an
 * 8-to-1 proof (`consolidate8`), and its fee comes from the same position, because the proof has
 * room for one note back and so can't return change in another asset. A combine paid from another
 * position leaves this one's notes as they are.
 */

/** The most notes of one position a send, swap or withdrawal spends. */
export const NOTES_PER_ACTION = 2;

export interface NotesPosition {
  id: string;
  symbol: string;
  mode: string;
  decimals: number;
}
export interface OwnedNote {
  /** The position, as its id's number. */
  asset: bigint;
  /** In position shares. */
  value: bigint;
  /** The note's nullifier: one per note, where commitments repeat. Open orders name theirs. */
  leaf: bigint;
}

/** One position's notes, as the card lists them. */
export interface PositionNotes {
  id: string;
  /** "USDT · Idle". */
  label: string;
  symbol: string;
  mode: string;
  decimals: number;
  /** The position's free notes: those a combine merges. */
  notes: number;
  /** Notes an open order holds. Nothing else, a combine included, uses them until it closes. */
  held: number;
  /** The position's balance, in the asset. */
  assets: bigint;
  /** The most one action can use now, in the asset: its two largest free notes. */
  oneAction: bigint;
  /** More than two free notes: one action can't use all of it. Combining fixes that. */
  combine: boolean;
  /** Every note, free or held, in the asset at the position's share price: largest first. */
  each: { assets: bigint; held: boolean }[];
}

export const positionLabel = (p: Pick<NotesPosition, "symbol" | "mode">) =>
  p.mode === "idle"
    ? t("{symbol} · Idle", { symbol: p.symbol })
    : `${p.symbol} · Aave`;

export const noteCount = (n: number) =>
  plural(n, "{count} note", "{count} notes", { count: n });

/**
 * Each position holding notes, with its verdict. Positions to combine come first, then the
 * largest balances.
 */
export function positionNotes(
  positions: readonly NotesPosition[],
  notes: readonly OwnedNote[],
  balances: Readonly<
    Record<string, { shares: bigint; assets: bigint } | undefined>
  >,
  held: ReadonlySet<bigint>,
): PositionNotes[] {
  const rows: PositionNotes[] = [];
  for (const p of positions) {
    const own = notes.filter((n) => n.asset === BigInt(p.id));
    if (!own.length) continue;
    const free = own
      .filter((n) => !held.has(n.leaf))
      .map((n) => n.value)
      .sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
    const top = free
      .slice(0, NOTES_PER_ACTION)
      .reduce((sum, value) => sum + value, 0n);
    const balance = balances[p.id];
    const assets = balance?.assets ?? 0n;
    const inAssets = (shares: bigint) =>
      balance?.shares ? (shares * balance.assets) / balance.shares : 0n;
    const oneAction = inAssets(top);
    const each = own
      .map((n) => ({ assets: inAssets(n.value), held: held.has(n.leaf) }))
      .sort((a, b) => (a.assets > b.assets ? -1 : a.assets < b.assets ? 1 : 0));
    rows.push({
      id: p.id,
      label: positionLabel(p),
      symbol: p.symbol,
      mode: p.mode,
      decimals: p.decimals,
      notes: free.length,
      held: own.length - free.length,
      assets,
      oneAction: oneAction > assets ? assets : oneAction,
      combine: free.length > NOTES_PER_ACTION,
      each,
    });
  }
  return rows.sort(
    (a, b) =>
      Number(b.combine) - Number(a.combine) ||
      (a.assets > b.assets ? -1 : a.assets < b.assets ? 1 : 0),
  );
}

/** A combine whose proofs are saved but not all executed. */
export interface CombineJob {
  id: string;
  terms: { steps: number; deadline: bigint };
}
export interface UnfinishedCombine {
  id: string;
  /** The position it combines (the one its fee comes from), when this device knows it. */
  position?: string;
  done: number;
  steps: number;
  /** Until its deadline. Until then the account spends nothing else. */
  secondsLeft: bigint;
}

/**
 * Combines that stopped partway and can still finish: some steps done onchain (`progress`, by job),
 * the deadline not passed. A finished or expired one is history: its executed steps are ordinary
 * notes now, and the account is free again.
 */
export function unfinishedCombines(
  jobs: readonly CombineJob[],
  progress: ReadonlyMap<string, number>,
  chainTime: bigint,
  feePositions: ReadonlyMap<string, string>,
): UnfinishedCombine[] {
  return jobs.flatMap((job) => {
    const done = progress.get(job.id);
    if (
      done === undefined ||
      done >= job.terms.steps ||
      chainTime > job.terms.deadline
    )
      return [];
    return [
      {
        id: job.id,
        position: feePositions.get(job.id),
        done,
        steps: job.terms.steps,
        secondsLeft: job.terms.deadline - chainTime,
      },
    ];
  });
}

/** "Combining USDT · Idle stopped partway: 1 of 2 steps done." */
export function unfinishedText(job: UnfinishedCombine, label?: string) {
  return label === undefined
    ? plural(
        job.steps,
        "Combining your notes stopped partway: {done} of # step done.",
        "Combining your notes stopped partway: {done} of # steps done.",
        { done: job.done },
      )
    : plural(
        job.steps,
        "Combining {label} stopped partway: {done} of # step done.",
        "Combining {label} stopped partway: {done} of # steps done.",
        { label, done: job.done },
      );
}
/** What an unfinished combine holds up, and for how long at most. */
export function unfinishedWait(job: UnfinishedCombine) {
  const minutes = Math.max(1, Math.ceil(Number(job.secondsLeft) / 60));
  return plural(
    minutes,
    "Other actions wait until it finishes, or for at most # more minute.",
    "Other actions wait until it finishes, or for at most # more minutes.",
  );
}

/** What a combine or a collection does, for its review. */
/**
 * The steps that combine `own` free notes of a position into one.
 *
 * - The funding wallet merges up to eight notes a step (`merge`), each into one.
 * - A relayed merge first pays the relayer from one note: the smallest outside the eight, whose
 *   change stays (n → n − 7), or one of them when no note is outside (n → 2). Two notes are then
 *   joined by one relayed transfer to the account itself (`pair`).
 */
export function combineSteps(
  own: number,
  relayed: boolean,
): ("merge" | "pair")[] {
  if (own < 2) return [];
  if (!relayed) return Array(Math.ceil((own - 1) / 7)).fill("merge");
  const steps: ("merge" | "pair")[] = [];
  let left = own;
  while (left >= 3) {
    steps.push("merge");
    left = left >= 9 ? left - 7 : 2;
  }
  steps.push("pair");
  return steps;
}

export interface CollectionPlan {
  /** The position paying the fee, whose notes it merges. */
  label: string;
  /** That position's notes before and after. */
  before: number;
  after: number;
  /** Received payments it collects, in any position. */
  payments: number;
  steps: number;
}
/** "Combines 6 USDT · Idle notes into 1, in 2 steps." */
export function collectionSummary(plan: CollectionPlan) {
  const combines = plan.before > plan.after;
  const { before, after, label, payments, steps } = plan;
  if (payments && combines)
    return payments === 1
      ? steps === 1
        ? en`Collects ${payments} received payment and combines ${before} ${label} notes into ${after}, in ${steps} step.`
        : en`Collects ${payments} received payment and combines ${before} ${label} notes into ${after}, in ${steps} steps.`
      : steps === 1
        ? en`Collects ${payments} received payments and combines ${before} ${label} notes into ${after}, in ${steps} step.`
        : en`Collects ${payments} received payments and combines ${before} ${label} notes into ${after}, in ${steps} steps.`;
  if (payments)
    return payments === 1
      ? steps === 1
        ? en`Collects ${payments} received payment into your balance, in ${steps} step.`
        : en`Collects ${payments} received payment into your balance, in ${steps} steps.`
      : steps === 1
        ? en`Collects ${payments} received payments into your balance, in ${steps} step.`
        : en`Collects ${payments} received payments into your balance, in ${steps} steps.`;
  if (combines)
    return steps === 1
      ? en`Combines ${before} ${label} notes into ${after}, in ${steps} step.`
      : en`Combines ${before} ${label} notes into ${after}, in ${steps} steps.`;
  return steps === 1 ? en`Takes ${steps} step.` : en`Takes ${steps} steps.`;
}
/** "USDT · Idle: 1 note." */
export const combinedText = (label: string, notes: number) =>
  plural(notes, "{label}: {count} note.", "{label}: {count} notes.", {
    label,
    count: notes,
  });
