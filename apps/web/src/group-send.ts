import {
  partitionInputs,
  type BatchTier,
  type BatchWindow,
  type RelayBatchState,
} from "@seal-pool/sdk/stark";
import { en } from "../../shared/i18n/core";
import { slotWindows } from "./batch-settlement";

/**
 * Several direct payments batched together: each row is its own send, a batch slot with one or
 * two notes of its own (`partitionInputs`), since no slot can spend another's change before that
 * one settles. The rows are proved and queued one after another; the relayer starts a batch only
 * once the queued fees cover it and no slot has come for a while, so they wait together. Pure.
 */

/** At most this many rows: a batch holds at most 16 slots. */
export const GROUP_MAX = 16;
/** A group this large shares a batch of 4 when the queue has fewer than 4 others waiting. */
export const GROUP_TIER_FROM = 4;

/** A free note of the position the group pays from (`SealAccount.freeNotes`). */
export interface GroupNote {
  cm: string;
  shares: bigint;
  index: number;
  /** A committed root holds it; else a spend of it names the pool's current root. */
  committed: boolean;
}

/** One row's place in the plan: its own notes, and whether one is newer than every committed root. */
export interface GroupSlot {
  row: number;
  notes: string[];
  fresh: boolean;
}

/**
 * Each row's notes, for `shares[row]` plus its slot's `fee`, in the order the rows were entered:
 * notes a committed root holds first. Rows no notes left can hold are `unfit`.
 */
export function groupPlan(
  notes: readonly GroupNote[],
  shares: readonly bigint[],
  fee: bigint,
): { slots: GroupSlot[]; unfit: number[] } {
  const { spends, unfit } = partitionInputs(
    notes,
    shares.map((amount) => amount + fee),
    (note) => note.committed,
  );
  return {
    slots: spends.map(({ index, inputs }) => ({
      row: index,
      notes: inputs.map((note) => note.cm),
      fresh: inputs.some((note) => !note.committed),
    })),
    unfit,
  };
}

/**
 * Said when only some rows fit: the free notes can't give every row its own, and the rest wait
 * for these to settle and free their change. Undefined when all fit.
 */
export function fitMessage(fit: number, total: number) {
  if (fit >= total) return undefined;
  return fit === 0
    ? en(
        "None of these fit: each send in a batch needs its own notes, and your free notes can’t cover any of them yet. Send them after your other actions settle, or one at a time now.",
      )
    : en`${fit} of ${total} fit: each send in a batch needs its own notes, and your free notes cover only these. Send the rest after these settle, when their change is free again.`;
}

/**
 * The tier a group starts on: a batch of 4 for a group of 4 or more while fewer than 4 others
 * wait (`GET /relay/batch`), as the group can nearly fill one itself; else the relayer's default.
 */
export function groupTier({
  count,
  state,
  tiers,
  defaultTier,
}: {
  count: number;
  state: RelayBatchState | undefined;
  tiers: readonly BatchTier[];
  defaultTier: BatchTier;
}): BatchTier {
  return count >= GROUP_TIER_FROM &&
    tiers.includes(4) &&
    state?.enabled &&
    state.queue.queued < GROUP_TIER_FROM
    ? 4
    : defaultTier;
}

/** The waits a group may take: an hour at most when one of its slots names the current root. */
export const groupWindows = (
  windows: readonly BatchWindow[],
  slots: readonly GroupSlot[],
) =>
  slotWindows(
    windows,
    slots.some((slot) => slot.fresh),
  );

/** Where a row is: not yet sent, being proved and queued, waiting in its batch, or not. */
export type GroupRowState =
  | { state: "waiting" }
  | { state: "sending" }
  | { state: "queued"; deadline: number }
  | { state: "sent" }
  | { state: "failed"; error: string }
  | { state: "unfit" };

/** Whether a row's send is over: it no longer needs the page, though it may still be retried. */
export const groupRowDone = (row: GroupRowState) =>
  row.state === "queued" ||
  row.state === "sent" ||
  row.state === "failed" ||
  row.state === "unfit";
