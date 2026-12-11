import type {
  BatchTier,
  BatchWindow,
  RelayBatchGas,
  RelayBatchState,
} from "@seal-pool/sdk/stark";
import { en } from "../../shared/i18n/core";
import { aboutText } from "./batch-settlement";

/**
 * Which way the review recommends for a batchable action, from the relayer's queue now
 * (`GET /relay/batch`), for the tier and wait picked. Pure.
 *
 * - Batched, when a batch is likely: the relayer's forecast for the tier and wait gives it at
 *   least even odds, or at least 4 others wait and their fees already cover half the batch.
 * - Otherwise Send now. When the next base fee is more than 20% over its 30-day median the review
 *   says so, since a batch at a lower price may cover more, but still recommends Send now: nothing
 *   sends it later on its own (a scheduled direct fallback is a later phase).
 */
export interface BatchAdvice {
  pick: "batch" | "direct";
  why: "likely" | "quiet" | "gas-high";
  /** Sentences, in English, each shown with `say()`. */
  text: string[];
}

/** Forecast odds at or above this make the batch the recommendation. */
export const LIKELY_PROBABILITY = 0.5;
/** Or at least this many others waiting, whose fees cover at least this share of the batch. */
export const LIKELY_QUEUED = 4;
export const LIKELY_COVERAGE_BPS = 5000;
/** Gas counts as high above this share of its 30-day median: 120%. */
export const HIGH_GAS_PERCENT = 120n;

/**
 * How far the next base fee is over its 30-day median, in whole percent, when it is more than
 * 20% over; undefined at or within 20%, or without a median yet. Base fee against the median of
 * base fees: the start price adds the tip and headroom, which the median has none of.
 */
export function gasAboveMedian(gas?: RelayBatchGas) {
  const median = gas?.median30dWei;
  if (!gas || !median || median <= 0n) return undefined;
  if (gas.baseFeeWei * 100n <= median * HIGH_GAS_PERCENT) return undefined;
  return Number(((gas.baseFeeWei - median) * 100n) / median);
}

const others = (count: number) =>
  count === 1 ? en("1 other is waiting.") : en`${count} others are waiting.`;

export function batchAdvice({
  state,
  tier,
  window,
  now,
  directFee,
  saving,
  until,
}: {
  state?: RelayBatchState;
  tier: BatchTier;
  window: BatchWindow;
  /** Unix seconds. */
  now: number;
  /** The direct route's fee, as the review shows it. */
  directFee: string;
  /** The whole percent the slot picked saves on the direct fee, when quoted. */
  saving?: number;
  /** A deadline (Unix seconds) as the review says it: "9:40 PM". */
  until: (deadline: number) => string;
}): BatchAdvice | undefined {
  if (!state?.enabled) return undefined;
  const { queue } = state;
  const forecast = state.forecast.find(
    (entry) => entry.tier === tier && entry.window === window,
  );
  const likely =
    (forecast !== undefined && forecast.probability >= LIKELY_PROBABILITY) ||
    (queue.queued >= LIKELY_QUEUED && queue.coverageBps >= LIKELY_COVERAGE_BPS);
  if (likely) {
    const latest = until(now + window);
    return {
      pick: "batch",
      why: "likely",
      text: [
        queue.queued
          ? others(queue.queued)
          : en("No one else is waiting yet, but batches form often."),
        forecast?.etaSeconds != null
          ? en`Likely included within about ${aboutText(forecast.etaSeconds)} (by ${latest} at the latest).`
          : en`Likely included by ${latest} at the latest.`,
        ...(saving !== undefined && saving > 0
          ? [en`Save about ${saving}%.`]
          : []),
      ],
    };
  }
  const waiting = queue.queued
    ? queue.queued === 1
      ? en("Only 1 other is waiting.")
      : en`Only ${queue.queued} others are waiting.`
    : en("No one else is waiting.");
  const sendNow = en`A batch may not form in time; settling now costs ${directFee}.`;
  const high = gasAboveMedian(state.gas);
  if (high !== undefined)
    return {
      pick: "direct",
      why: "gas-high",
      text: [
        waiting,
        en`Gas is ${high}% above its 30-day median, so waiting may find a cheaper batch.`,
        sendNow,
      ],
    };
  return { pick: "direct", why: "quiet", text: [waiting, sendNow] };
}

/**
 * What a pending slot's card in Activity says of its batch (`GET /relay/batch`): how many other
 * proofs share its batch, how long it has before it times out, and, while it still waits, how much
 * of the batch the queued fees cover, the start price that covers them and when such a slot likely
 * settles (the forecast for its tier and wait). Pure.
 */
export interface BatchQueueView {
  /**
   * Other proofs in its batch: the rest of the queue a batch would take now (at most `slots`)
   * while it waits, the rest of the batch in flight once its batch is under way. Absent when the
   * relayer's queue can't say (not read yet, or no batch in flight).
   */
  others?: number;
  /** The queued fees over the batch's cost, 0–100 (more than covered shows as 100); while queued. */
  coveredPercent?: number;
  /** "12" (gwei): the batch starts once the start price is at or below it; while queued. */
  triggerGwei?: string;
  /** Seconds until it likely settles: a batch in flight's own ETA, else the forecast's. */
  etaSeconds?: number;
  /** Seconds before its deadline, when it times out; 0 once passed. */
  leftSeconds: number;
}

/** A pending slot's stage: still in the queue, or in a batch under way. */
export type BatchQueueStage = "queued" | "under-way";

export function batchQueueView({
  state,
  stage = "queued",
  deadline,
  tier,
  window,
  now,
  gwei,
}: {
  state?: RelayBatchState;
  stage?: BatchQueueStage;
  /** Unix seconds. */
  deadline: number;
  tier?: BatchTier;
  window?: BatchWindow;
  now: number;
  gwei: (wei: bigint) => string;
}): BatchQueueView {
  const leftSeconds = Math.max(0, deadline - now);
  if (!state?.enabled) return { leftSeconds };
  if (stage === "under-way") {
    const flight = state.inFlight;
    return flight
      ? {
          others: Math.max(0, flight.slots - 1),
          ...(flight.etaSeconds != null
            ? { etaSeconds: flight.etaSeconds }
            : {}),
          leftSeconds,
        }
      : { leftSeconds };
  }
  const { queue } = state;
  const forecast = state.forecast.find(
    (entry) =>
      entry.tier === (tier ?? state.defaultTier) &&
      (window === undefined || entry.window === window),
  );
  return {
    // This slot is one of the queued: a batch takes at most `slots` of them.
    others: Math.max(0, Math.min(queue.queued, state.slots) - 1),
    coveredPercent: Math.min(100, Math.floor(queue.coverageBps / 100)),
    ...(queue.triggerGasPriceWei !== null
      ? { triggerGwei: gwei(queue.triggerGasPriceWei) }
      : {}),
    ...(forecast?.etaSeconds != null
      ? { etaSeconds: forecast.etaSeconds }
      : {}),
    leftSeconds,
  };
}
