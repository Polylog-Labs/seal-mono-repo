/**
 * Received reclaimable payments, collected on their own (docs/guides/SEND.md#receive-and-use-funds).
 *
 * A reclaimable payment's sender keeps its opening, so they can compute its nullifier and see the
 * transaction that spends it. SEAL never spends one in a withdrawal, swap, private quote or
 * payment (the SDK's `spendable` lists ordinary notes only): it first claims it into an ordinary
 * note of the account, and that claim is all the sender sees. While the account is open, each
 * newly received payment gets a random wait, drawn uniformly from 2 to 20 minutes with the
 * browser's cryptographic randomness, and is then claimed on its own: one payment per claim, so
 * no transaction joins two senders' payments. The wait is kept per payment in the account's vault
 * on this device (`autoCollect`), so a reload neither restarts it nor reveals a pattern; a wait
 * that ran out while SEAL was closed is drawn again, 1 to 5 minutes from when it opens.
 *
 * A claim costs the relayer's fee, taken from the payment. A payment worth less than
 * `AUTO_COLLECT_FEE_MULTIPLE` times that fee (the claim quote's, when it is scheduled and again
 * when it is due) is left to collect by hand. Pure, apart from the preference in localStorage.
 */

import { plural, t } from "../../shared/i18n/core";

const MINUTE = 60_000;
/** The wait before a newly received payment is collected. */
export const COLLECT_WAIT_MS = { min: 2 * MINUTE, max: 20 * MINUTE } as const;
/** A wait that ran out while SEAL was closed: drawn again from when it opens. */
export const LATE_WAIT_MS = { min: 1 * MINUTE, max: 5 * MINUTE } as const;
/** The longest wait between tries of a claim that failed. */
export const MAX_RETRY_MS = 30 * MINUTE;
/** A payment is collected on its own only when it is worth at least this many claim fees. */
export const AUTO_COLLECT_FEE_MULTIPLE = 25n;

export type WaitRange = { readonly min: number; readonly max: number };

/**
 * One payment's plan, by its note's nullifier.
 * - `due`: when it is collected (ms since the epoch);
 * - `tries`: claims that failed and will be tried again;
 * - `manual`: left to collect by hand: `small` (worth less than 25 claim fees) or `failed` (its
 *   proof doesn't fit this device's memory, or the claim can't be made on its own).
 */
export interface CollectPlan {
  due: number;
  tries?: number;
  manual?: "small" | "failed";
}
export type CollectSchedule = Record<string, CollectPlan>;

/** A uniform number in [0, 1) from 53 bits of the browser's cryptographic randomness. */
export function cryptoUnit(): number {
  const [high, low] = crypto.getRandomValues(new Uint32Array(2));
  return ((high >>> 5) * 67_108_864 + (low >>> 6)) / 9_007_199_254_740_992;
}

/** A wait drawn uniformly from `range`, in whole milliseconds. */
export function randomWait(range: WaitRange, unit: () => number = cryptoUnit) {
  return range.min + Math.floor(unit() * (range.max - range.min + 1));
}

/** Whether a payment of `value` is worth collecting on its own at a claim fee of `fee` (shares). */
export const worthCollecting = (value: bigint, fee: bigint) =>
  value >= AUTO_COLLECT_FEE_MULTIPLE * fee;

/** The saved schedule, its malformed entries dropped. */
export function readSchedule(value: unknown): CollectSchedule {
  const out: CollectSchedule = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [key, plan] of Object.entries(value as Record<string, unknown>)) {
    if (!/^0x[\da-f]{64}$/.test(key) || !plan || typeof plan !== "object")
      continue;
    const { due, tries, manual } = plan as Record<string, unknown>;
    if (typeof due !== "number" || !Number.isFinite(due) || due < 0) continue;
    out[key] = {
      due,
      ...(typeof tries === "number" && Number.isInteger(tries) && tries > 0
        ? { tries }
        : {}),
      ...(manual === "small" || manual === "failed" ? { manual } : {}),
    };
  }
  return out;
}

const same = (a: CollectSchedule, b: CollectSchedule) =>
  JSON.stringify(a) === JSON.stringify(b);

/**
 * The schedule for the payments waiting now (`pending`, by nullifier): a payment collected, or
 * taken back by its sender, leaves it. With `opened` (the account just opened, or the setting was
 * just turned on), a wait that ran out is drawn again from `late`, so nothing is claimed the
 * moment SEAL opens.
 */
export function planCollections(
  schedule: CollectSchedule,
  pending: readonly string[],
  now: number,
  {
    opened = false,
    late = LATE_WAIT_MS,
  }: { opened?: boolean; late?: WaitRange } = {},
  unit: () => number = cryptoUnit,
): { schedule: CollectSchedule; changed: boolean } {
  const waiting = new Set(pending);
  const next: CollectSchedule = {};
  for (const [key, plan] of Object.entries(schedule)) {
    if (!waiting.has(key)) continue;
    next[key] =
      opened && !plan.manual && plan.due <= now
        ? { ...plan, due: now + randomWait(late, unit) }
        : plan;
  }
  return { schedule: next, changed: !same(schedule, next) };
}

/**
 * A payment found for the first time, given its claim fee now: scheduled after a random wait, or
 * left to collect by hand when it is worth less than 25 fees.
 */
export function admitPayment(
  schedule: CollectSchedule,
  key: string,
  value: bigint,
  fee: bigint,
  now: number,
  wait: WaitRange = COLLECT_WAIT_MS,
  unit: () => number = cryptoUnit,
): CollectSchedule {
  if (schedule[key]) return schedule;
  return {
    ...schedule,
    [key]: worthCollecting(value, fee)
      ? { due: now + randomWait(wait, unit) }
      : { due: 0, manual: "small" },
  };
}

/** Payments found but not planned yet: their claim fee is still to be quoted. */
export const unplanned = (
  schedule: CollectSchedule,
  pending: readonly string[],
) => pending.filter((key) => !schedule[key]);

/** The one payment to collect now: the earliest due, never one left to collect by hand. */
export function dueCollection(
  schedule: CollectSchedule,
  pending: readonly string[],
  now: number,
): string | undefined {
  let best: string | undefined;
  for (const key of pending) {
    const plan = schedule[key];
    if (!plan || plan.manual || plan.due > now) continue;
    if (best === undefined || plan.due < schedule[best].due) best = key;
  }
  return best;
}

/** How a claim that didn't go through ends. */
export type CollectFailure =
  /** The relayer or the network failed: tried again later, each wait longer. */
  | "retry"
  /** It can't be made on its own (out of memory): collected by hand. */
  | "failed"
  /** The claim fee rose past a 25th of the payment: collected by hand. */
  | "small"
  /** Collected elsewhere, or taken back by its sender: nothing left to do. */
  | "gone";

/** The wait before try `tries + 1`: 1, 2, 4… minutes up to 30, with up to a minute of jitter. */
export const retryWait = (tries: number, unit: () => number = cryptoUnit) =>
  Math.min(MAX_RETRY_MS, MINUTE * 2 ** Math.max(0, tries - 1)) +
  randomWait({ min: 0, max: MINUTE }, unit);

export function collectFailed(
  schedule: CollectSchedule,
  key: string,
  now: number,
  failure: CollectFailure,
  unit: () => number = cryptoUnit,
): CollectSchedule {
  const plan = schedule[key];
  if (!plan) return schedule;
  const next = { ...schedule };
  if (failure === "gone") delete next[key];
  else if (failure === "retry") {
    const tries = (plan.tries ?? 0) + 1;
    next[key] = { due: now + retryWait(tries, unit), tries };
  } else next[key] = { due: 0, manual: failure };
  return next;
}

/** A collected payment leaves the schedule. */
export function collected(schedule: CollectSchedule, key: string) {
  const next = { ...schedule };
  delete next[key];
  return next;
}

/** Whole minutes until `due`, at least one. */
export const minutesUntil = (due: number, now: number) =>
  Math.max(1, Math.ceil((due - now) / MINUTE));

// ------------------------------------------------------------------ the preference

const PREFERENCE_KEY = "seal:auto-collect";
export const PREFERENCE_EVENT = "seal:auto-collect-preference";
let memoryPreference = true;

/** Collect received payments automatically: on unless turned off on this device. */
export function autoCollectEnabled() {
  try {
    return localStorage.getItem(PREFERENCE_KEY) !== "off";
  } catch {
    return memoryPreference;
  }
}

export function setAutoCollectEnabled(on: boolean) {
  memoryPreference = on;
  try {
    if (on) localStorage.removeItem(PREFERENCE_KEY);
    else localStorage.setItem(PREFERENCE_KEY, "off");
  } catch {
    /* Kept in memory for this tab. */
  }
  window.dispatchEvent(new Event(PREFERENCE_EVENT));
}

/** What a received payment's row says of its collection, if anything. */
export function collectStatusText(
  plan: CollectPlan | undefined,
  running: boolean,
  now: number,
): string | undefined {
  if (running) return t("Collecting now…");
  if (!plan) return undefined;
  if (plan.manual === "small") return t("Collect manually — small payment");
  if (plan.manual) return t("Collect manually");
  return plural(
    minutesUntil(plan.due, now),
    "Collecting in about # min",
    "Collecting in about # min",
  );
}
