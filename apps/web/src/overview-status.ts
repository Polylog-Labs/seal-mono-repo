import { plural, t } from "../../shared/i18n/core";
import type { PoolEvent } from "@seal-pool/sdk/stark";
import { GOOD_DEPOSITS, GOOD_HOURS } from "./shield-guidance";
import type { AppUpdate } from "./app-updates";

/** One append: an action's new notes in tree order from `firstIndex`, with the root after them. */
const HOUR = 3_600_000;

export interface PoolNotes {
  /** Leaves in the pool commitment tree. */
  total: number;
  /**
   * Notes added after the given transaction's own notes. Unknown when that
   * transaction isn't among the logs read.
   */
  since?: number;
}

/** The append index makes the tree size exact even when the first logs were pruned. */
export function poolNotes(
  logs: readonly PoolEvent[],
  after?: string,
): PoolNotes | undefined {
  let total: number | undefined;
  let afterEnd: number | undefined;
  const target = after?.toLowerCase();
  for (const log of logs) {
    let end: number;
    if (log.event === "Transact") end = log.firstIndex + log.cm.length;
    else if (log.event === "Deposit" || log.event === "Consolidate")
      end = log.leaf + 1;
    else continue;
    total = Math.max(total ?? 0, end);
    if (log.tx === target) afterEnd = Math.max(afterEnd ?? 0, end);
  }
  return total === undefined
    ? undefined
    : afterEnd === undefined
      ? { total }
      : { total, since: total - afterEnd };
}

export interface PrivacyHint {
  good: boolean;
  needNotes: number;
  needHours: number;
}

/**
 * Whether a withdrawal now would be hard to link to the latest deposit: the
 * same thresholds the Shield page uses, applied to every note in the pool.
 */
export function privacyHint(
  since: number,
  lastDepositAt: number,
  now: number,
): PrivacyHint {
  const hours = Math.max(0, (now - lastDepositAt) / HOUR);
  return {
    good: since >= GOOD_DEPOSITS && hours >= GOOD_HOURS,
    needNotes: Math.max(0, GOOD_DEPOSITS - since),
    needHours: Math.max(0, Math.ceil(GOOD_HOURS - hours)),
  };
}

/** "3 days", "5 hours", "under an hour". */
export function timeInPool(since: number, now: number) {
  const hours = Math.floor(Math.max(0, now - since) / HOUR);
  if (hours < 1) return t("under an hour");
  if (hours < 48) return plural(hours, "# hour", "# hours");
  const days = Math.floor(hours / 24);
  return plural(days, "{days} day", "{days} days", { days });
}

/** The account's most recent deposit in its own activity: the privacy figures count from it. */
export function lastDepositOf<T extends { kind: string; timestamp: number }>(
  activity: readonly T[] = [],
): T | undefined {
  return activity.reduce<T | undefined>(
    (latest, item) =>
      item.kind === "deposit" && (!latest || item.timestamp > latest.timestamp)
        ? item
        : latest,
    undefined,
  );
}

/**
 * How long since the account's most recent deposit: "5 hours", "3 days" (from 48 hours), "Under
 * an hour", or "No deposits yet". The time a withdrawal's privacy counts from.
 */
export function sinceLastDeposit(
  activity: readonly { kind: string; timestamp: number }[] | undefined,
  now: number,
) {
  const last = lastDepositOf(activity);
  if (!last) return t("No deposits yet");
  return now - last.timestamp < HOUR
    ? t("Under an hour")
    : timeInPool(last.timestamp, now);
}

export type OverviewStatus =
  | { kind: "welcome" }
  | { kind: "locked" }
  | { kind: "syncing" }
  | { kind: "retry" }
  | { kind: "collect"; count: number }
  | { kind: "update"; update: AppUpdate }
  | { kind: "start" }
  | { kind: "privacy" };

/**
 * The overview's side card shows one message at a time, the most important
 * first. It never rotates: something that needs you (a locked account, a
 * payment to collect) wins, then rare release news, and otherwise the
 * account's own privacy.
 */
export function overviewStatus({
  locked,
  open,
  synced,
  syncing,
  incoming,
  update,
  empty,
}: {
  /** An account is saved on this device but not unlocked. */
  locked: boolean;
  /** An account is unlocked. */
  open: boolean;
  /** Its balances have been read. */
  synced: boolean;
  syncing: boolean;
  /** Received payments waiting to be collected. */
  incoming: number;
  update?: AppUpdate;
  /** Nothing is deposited yet. */
  empty: boolean;
}): OverviewStatus {
  if (locked) return { kind: "locked" };
  if (!open) return { kind: "welcome" };
  if (!synced) return { kind: syncing ? "syncing" : "retry" };
  if (incoming > 0) return { kind: "collect", count: incoming };
  if (update) return { kind: "update", update };
  if (empty) return { kind: "start" };
  return { kind: "privacy" };
}

/**
 * The balance's sync state, for the dot beside it: "syncing" while the open account's balances
 * are read from the chain (a pulsing dot), "synced" once they have been (steady), "saved" for
 * the account file's figures when no sync has confirmed them (a sync that failed: steady, grey),
 * and "none" with no account open or nothing to show.
 */
export type BalanceSync = "syncing" | "synced" | "saved" | "none";

export function balanceSync({
  open,
  syncing,
  shown,
  syncedAt,
}: {
  /** An account is unlocked. */
  open: boolean;
  /** Its sync is reading balances now. */
  syncing: boolean;
  /** Balances are on screen: saved ones, or synced ones. */
  shown: boolean;
  /** When a sync last confirmed them; 0 for never. */
  syncedAt: number;
}): BalanceSync {
  if (!open) return "none";
  if (syncing) return "syncing";
  if (!shown) return "none";
  return syncedAt > 0 ? "synced" : "saved";
}
