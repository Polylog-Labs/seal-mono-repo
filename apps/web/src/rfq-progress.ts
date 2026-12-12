import { en, say, t } from "../../shared/i18n/core";
import { useSyncExternalStore } from "react";
import type { RfqStage } from "./rfq-route";
import type { ReviewStep } from "./components/ReviewSteps";
import { RFQ_STAGE_TEXT, type MakerOffer } from "./rfq-route";

/**
 * A private-quote trade's settlement as a list of steps, like a deposit's: the stages
 * `RfqTaker.acceptQuote` reports, grouped into what the person can follow. Each step is done,
 * running, waiting or failed, and a done step says how long it took. Pure, apart from the one
 * store at the end that the hook writes and the panel reads.
 */

/** The steps, in order: each one's title once done, and while it runs or waits when they differ. */
export const RFQ_STEPS: readonly Omit<ReviewStep, "detail">[] = [
  {
    title: en("Proof generated"),
    running: en("Generating proof"),
    waiting: en("Generate proof"),
  },
  {
    title: en("Sent to the maker"),
    running: en("Sending to the maker"),
    waiting: en("Send to the maker"),
  },
  { title: en("Maker signed its side") },
  { title: en("Confirmed on chain") },
  { title: en("Private balance updated") },
];

/** The step a stage runs, or `RFQ_STEPS.length` once the trade settled. */
export function rfqStepIndex(stage: RfqStage): number {
  switch (stage) {
    case "fee":
    case "proving":
      return 0;
    case "proved":
      return 1;
    case "accepted":
      return 2;
    case "maker-leg":
    case "submitting":
    case "settling":
      return 3;
    case "confirmed":
      return 4;
    case "settled":
      return RFQ_STEPS.length;
  }
}

/** The quote being taken, and where its trade stands. */
export interface RfqProgress {
  requestId: string;
  maker: string;
  validUntil: number;
  buyShares: bigint;
  chainId: number;
  /** The hook's round the quote came from. */
  round?: number;
  /** The last stage reported. */
  stage: RfqStage;
  /**
   * When each step started, in milliseconds, by step index; the entry past the last step is when
   * the trade settled. A step the trade went past without a report stays undefined.
   */
  marks: (number | undefined)[];
  /** The settlement transaction, once a relayer reported it or it was found onchain. */
  transactionHash?: string;
  /** The running step failed. */
  failed?: boolean;
  /** When it failed, in milliseconds. */
  failedAt?: number;
}

const TX_HASH = /^0x[\da-f]{64}$/i;

export function startRfqProgress(
  quote: Pick<MakerOffer, "maker" | "validUntil" | "buyShares"> & {
    requestId: string;
    chainId: number;
    round?: number;
  },
  now = Date.now(),
): RfqProgress {
  const marks: (number | undefined)[] = new Array(RFQ_STEPS.length + 1);
  marks[0] = now;
  return {
    requestId: quote.requestId,
    maker: quote.maker,
    validUntil: quote.validUntil,
    buyShares: quote.buyShares,
    chainId: quote.chainId,
    round: quote.round,
    stage: "fee",
    marks,
  };
}

/** Moves on to `stage`, never back; a transaction hash is kept once known, the one found onchain
 * over the one a relayer reported. */
export function advanceRfqProgress(
  progress: RfqProgress,
  stage: RfqStage,
  detail: { transactionHash?: string } = {},
  now = Date.now(),
): RfqProgress {
  if (progress.failed) return progress;
  const hash =
    detail.transactionHash && TX_HASH.test(detail.transactionHash)
      ? detail.transactionHash
      : undefined;
  const transactionHash =
    hash && (stage === "confirmed" || !progress.transactionHash)
      ? hash
      : progress.transactionHash;
  const next = rfqStepIndex(stage);
  if (next < rfqStepIndex(progress.stage))
    return { ...progress, transactionHash };
  const marks = [...progress.marks];
  if (marks[next] === undefined) marks[next] = now;
  return { ...progress, stage, marks, transactionHash };
}

/** The running step failed. */
export function failRfqProgress(
  progress: RfqProgress,
  now = Date.now(),
): RfqProgress {
  return progress.failed || !rfqProgressRunning(progress)
    ? progress
    : { ...progress, failed: true, failedAt: now };
}

/** Neither settled nor failed. */
export const rfqProgressRunning = (progress: RfqProgress | undefined) =>
  Boolean(
    progress &&
      !progress.failed &&
      progress.marks[RFQ_STEPS.length] === undefined,
  );

/** Whether `offer` is the quote this trade takes (from round `requestId`, when given). A failed
 * trade no longer holds its quote. */
export function takesQuote(
  progress: RfqProgress | undefined,
  offer: Pick<MakerOffer, "maker" | "validUntil" | "buyShares">,
  requestId?: string,
): boolean {
  return Boolean(
    progress &&
      !progress.failed &&
      progress.maker.toLowerCase() === offer.maker.toLowerCase() &&
      progress.validUntil === offer.validUntil &&
      progress.buyShares === offer.buyShares &&
      (requestId === undefined ||
        progress.requestId.toLowerCase() === requestId.toLowerCase()),
  );
}

/** "0.4 s", "2.9 s", "14 s", "1 min 5 s". */
export function stepDurationText(ms: number, whole = false): string {
  const seconds = Math.max(0, ms) / 1000;
  if (seconds < 10 && !whole)
    return t("{seconds} s", { seconds: seconds.toFixed(1) });
  const rounded = Math.round(seconds);
  if (rounded < 60) return t("{seconds} s", { seconds: rounded });
  const minutes = Math.floor(rounded / 60);
  const rest = rounded % 60;
  return rest
    ? t("{minutes} min {seconds} s", { minutes, seconds: rest })
    : t("{minutes} min", { minutes });
}

/** The list to show at `now`, and the index of the running (or failed) step; past the last step
 * once the trade settled. */
export function rfqProgressSteps(
  progress: RfqProgress,
  now = Date.now(),
): { steps: ReviewStep[]; active: number; failed: boolean } {
  const active = rfqStepIndex(progress.stage);
  const { marks } = progress;
  const end = (index: number) => {
    for (let next = index + 1; next < marks.length; next++)
      if (marks[next] !== undefined) return marks[next];
    return undefined;
  };
  const steps = RFQ_STEPS.map((step, index): ReviewStep => {
    const started = marks[index];
    if (index < active) {
      const ended = end(index);
      return started !== undefined && ended !== undefined
        ? { ...step, detail: stepDurationText(ended - started) }
        : { ...step };
    }
    if (index === active && started !== undefined) {
      const elapsed = (progress.failedAt ?? now) - started;
      return progress.failed
        ? {
            ...step,
            detail: t("Stopped after {duration}", {
              duration: stepDurationText(elapsed, true),
            }),
          }
        : {
            ...step,
            detail: `${say(RFQ_STAGE_TEXT[progress.stage])} · ${stepDurationText(elapsed, true)}`,
          };
    }
    return { ...step };
  });
  return { steps, active, failed: Boolean(progress.failed) };
}

// The one trade in progress, written by `useRfqRoute` and read by the panel, the quote list and
// the review's validity row.
let current: RfqProgress | undefined;
const listeners = new Set<() => void>();

export function readRfqProgress() {
  return current;
}

export function setRfqProgress(next: RfqProgress | undefined) {
  if (next === current) return;
  current = next;
  for (const listener of listeners) listener();
}

/** Applies `update` to the trade for `requestId`; any other trade is left alone. */
export function updateRfqProgress(
  requestId: string,
  update: (progress: RfqProgress) => RfqProgress | undefined,
) {
  if (current?.requestId.toLowerCase() === requestId.toLowerCase())
    setRfqProgress(update(current));
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useRfqProgress() {
  return useSyncExternalStore(subscribe, readRfqProgress, readRfqProgress);
}
