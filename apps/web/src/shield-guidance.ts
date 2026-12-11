import { en, plural, t } from "../../shared/i18n/core";
import type { TokenSymbol } from "./assets";
import type { Arrival } from "./note-arrivals";

/**
 * A public pool event. Deposits and withdrawals show their asset and amount.
 * Every other private action (swap, transfer, fill, conversion) shows
 * neither, but it still adds notes to the same tree.
 */
export interface PoolEvent {
  id: string;
  kind: "deposit" | "action" | "withdraw";
  /**
   * Deposits and withdrawals; also a private action whose new note's asset is
   * public (an intent fill credits a visible asset). Shown only for the first two.
   */
  symbol?: TokenSymbol;
  /** Deposits and withdrawals only. */
  amount?: number;
  time: number;
  /** The transaction it is part of: a relayer's batch carries several events. */
  transaction?: string;
  /** This account's own action, known locally. Never inferred from chain data. */
  mine?: boolean;
}

/**
 * A withdrawal shows its asset, so it could have come from any deposit of that
 * asset or from any private action, whose asset nobody outside can see.
 */
export function addsCover(event: PoolEvent, symbol: TokenSymbol) {
  if (event.kind === "action") return !event.symbol || event.symbol === symbol;
  return event.kind === "deposit" && event.symbol === symbol;
}

/** New notes after yours that make a withdrawal hard to link back to it. */
export const GOOD_DEPOSITS = 20;
export const GOOD_HOURS = 24;
export const SOON_DEPOSITS = 5;
export const SOON_HOURS = 1;
const HOUR = 3_600_000;

export type WithdrawTiming = "wait" | "soon" | "good";

/**
 * What the counts start from: the latest time funds of the asset came into the account, your
 * deposit ("deposit"), or a payment you received or a swap that bought it ("arrival"); otherwise
 * neither is known and the pool's last 24 hours stand in. Your own private actions (a swap's
 * leftover, a split, a combine) bring nothing in, so they never restart the count.
 */
export type WithdrawAnchor = "deposit" | "arrival" | "pool";

export interface WithdrawGuidance {
  timing: WithdrawTiming;
  from: WithdrawAnchor;
  /** Notes that could hide the withdrawal since `from`; for "pool", in the last 24 hours. */
  notes: number;
  /** Hours since `from`; none for "pool". */
  hours?: number;
  /** How far there is still to go for a good withdrawal. */
  needNotes: number;
  needHours: number;
  /** Such notes in the last 24 hours. */
  recentNotes: number;
  /** Round amounts others deposit often, most common first. */
  commonAmounts: number[];
  /** A common amount up to your balance; withdrawing it blends in. */
  suggested?: number;
}

/** Rounds down to two significant figures: 1,234.5 → 1,200. */
export function roundAmount(value: number) {
  if (!(value > 0)) return 0;
  const scale = 10 ** (Math.floor(Math.log10(value)) - 1);
  return Math.floor(value / scale + 1e-9) * scale;
}

const isRound = (value: number) =>
  value > 0 && Math.abs(roundAmount(value) - value) <= value * 1e-9;

export function withdrawGuidance({
  events,
  symbol,
  balance,
  now,
  arrival,
}: {
  events: readonly PoolEvent[];
  symbol: TokenSymbol;
  balance: number;
  now: number;
  /** The latest transaction that brought `symbol` into this account (`note-arrivals.ts`). A bare
   * hash is one whose kind isn't known: a deposit of yours then counts first. */
  arrival?: string | Arrival;
}): WithdrawGuidance {
  const latest = (list: readonly PoolEvent[]) =>
    list.reduce<PoolEvent | undefined>(
      (found, event) => (!found || event.time > found.time ? event : found),
      undefined,
    );
  const deposit = latest(
    events.filter(
      (event) =>
        event.mine && event.kind === "deposit" && event.symbol === symbol,
    ),
  );
  const came =
    typeof arrival === "string"
      ? { transaction: arrival, kind: undefined }
      : arrival;
  const arrived = came
    ? latest(
        events.filter(
          (event) =>
            event.transaction?.toLowerCase() === came.transaction.toLowerCase(),
        ),
      )
    : undefined;
  // Whichever came in last: a deposit, a payment received or a buy. A bare hash may be the
  // account's own re-note, so a deposit of yours goes first.
  const anchor = came?.kind
    ? latest([deposit, arrived].filter((e) => e !== undefined))
    : (deposit ?? arrived);
  const from: WithdrawAnchor = !anchor
    ? "pool"
    : anchor === deposit || came?.kind === "deposit"
      ? "deposit"
      : "arrival";
  const cover = events.filter(
    (event) => !event.mine && addsCover(event, symbol),
  );
  const recentNotes = cover.filter(
    (event) => now - event.time <= 24 * HOUR,
  ).length;
  const notes = anchor
    ? cover.filter((event) => event.time > anchor.time).length
    : recentNotes;
  const hours = anchor ? Math.max(0, (now - anchor.time) / HOUR) : undefined;
  const others = events.filter(
    (event) =>
      !event.mine && event.kind === "deposit" && event.symbol === symbol,
  );
  const counts = new Map<number, number>();
  for (const event of others)
    if (event.amount !== undefined && isRound(event.amount))
      counts.set(event.amount, (counts.get(event.amount) ?? 0) + 1);
  const commonAmounts = [...counts]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1] || b[0] - a[0])
    .map(([amount]) => amount)
    .slice(0, 4);
  const fitting = commonAmounts
    .filter((amount) => amount <= balance)
    .sort((a, b) => b - a);
  const suggested =
    balance > 0
      ? (fitting[0] ?? (roundAmount(balance) || undefined))
      : undefined;
  // The pool's pace counts a whole day of notes: time is not what it lacks.
  const elapsed = hours ?? GOOD_HOURS;
  const timing: WithdrawTiming =
    notes >= GOOD_DEPOSITS && elapsed >= GOOD_HOURS
      ? "good"
      : notes >= SOON_DEPOSITS && elapsed >= SOON_HOURS
        ? "soon"
        : "wait";
  return {
    timing,
    from,
    notes,
    hours,
    needNotes: Math.max(0, GOOD_DEPOSITS - notes),
    needHours: Math.max(0, Math.ceil(GOOD_HOURS - elapsed)),
    recentNotes,
    commonAmounts,
    suggested,
  };
}

/** What is left before a good withdrawal, in plain words: "13 more notes and 2 more hours". */
export function stillNeeded({
  needNotes,
  needHours,
}: Pick<WithdrawGuidance, "needNotes" | "needHours">) {
  const notes =
    needNotes > 0 ? plural(needNotes, "# more note", "# more notes") : "";
  const hours =
    needHours > 0 ? plural(needHours, "# more hour", "# more hours") : "";
  return notes && hours
    ? t("{notes} and {hours}", { notes, hours })
    : notes || hours;
}

/** What would make this withdrawal stand out, in plain words. */
export function amountWarnings(
  amount: number,
  { events, symbol }: { events: readonly PoolEvent[]; symbol: TokenSymbol },
): string[] {
  if (!(amount > 0)) return [];
  const warnings: string[] = [];
  const matches = events.some(
    (event) =>
      event.mine &&
      event.kind === "deposit" &&
      event.symbol === symbol &&
      event.amount !== undefined &&
      Math.abs(event.amount - amount) <= event.amount * 0.005,
  );
  if (matches)
    warnings.push(
      en(
        "This matches one of your deposits. A different amount is harder to link.",
      ),
    );
  if (!isRound(amount))
    warnings.push(en("Unusual amounts stand out. Round amounts blend in."));
  return warnings;
}
