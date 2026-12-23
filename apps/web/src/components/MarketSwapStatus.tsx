import { useEffect, useState, type ReactNode } from "react";
import { ArrowUpRight } from "lucide-react";
import { ActionReview, type ActionReviewDetails } from "./FundsReview";
import { ReviewSteps } from "./ReviewSteps";
import { SealProgress } from "./SealProgress";
import { proofView, singleThreadText } from "./proof-loading";
import type { ProofTiming } from "./ProofStatus";
import {
  MARKET_SWAP_STEPS,
  marketSwapAnnouncement,
  marketSwapOutcome,
  marketSwapRunning,
  marketSwapSteps,
  type MarketSwap,
} from "../market-swap";
import { stepDurationText } from "../rfq-progress";
import { transactionExplorerUrl } from "../transaction-explorer";
import { say, t } from "../../../shared/i18n/core";
import "./market-swap.css";

interface SwapPreparation {
  review: ActionReviewDetails;
  proofs: readonly ProofTiming[];
  message?: string;
  orderStep?: number;
  publishing: boolean;
  controls: ReactNode;
}

/**
 * Preparing's share of the proof step: the step is a fifth of the swap's bar, so preparing moves
 * the bar's first 5%.
 */
const PREPARE_STEP_SHARE = 25;

/**
 * The swap's steps before it is published. `startedAt` is when it was submitted: preparing the
 * first proof eases the proof step's first share from then (`proofView`).
 */
function preparationSteps(
  preparation: SwapPreparation,
  now: number,
  startedAt: number,
) {
  const { proofs, message, orderStep, publishing } = preparation;
  const proof = proofs[proofs.length - 1];
  const elapsed =
    proof?.status === "generating" ? Math.max(0, now - proof.observedAt) : 0;
  const view = proof
    ? proofView({
        phase: proof.phase,
        // The first proof's preparation runs on the swap's own clock, from Submit.
        elapsedMs:
          proof.phase !== "proving" && proofs.length === 1
            ? now - startedAt
            : proof.elapsedMs + elapsed,
        provingElapsedMs:
          proof.provingElapsedMs === undefined
            ? undefined
            : proof.provingElapsedMs + elapsed,
        estimatedComputeMs: proof.estimatedComputeMs,
        complete: proof.status === "complete",
        prepareShare: PREPARE_STEP_SHARE,
      })
    : proofView({
        preparing: true,
        elapsedMs: now - startedAt,
        prepareShare: PREPARE_STEP_SHARE,
      });
  const fraction = view.progress / 100;
  // A split, when needed, makes the first of two proofs for this swap.
  const proofFraction =
    orderStep === undefined
      ? fraction
      : (orderStep + (orderStep === 1 && proofs.length === 1 ? 0 : fraction)) /
        2;
  const proofDetail = publishing
    ? stepDurationText(proofs.reduce((sum, part) => sum + part.elapsedMs, 0))
    : proof?.status === "generating"
      ? proof.phase === "proving"
        ? t("{percent}% estimated", { percent: Math.floor(view.progress) })
        : t("Preparing proof…")
      : message
        ? say(message)
        : t("Preparing your request…");
  return {
    active: publishing ? 1 : 0,
    failed: false,
    phase: undefined,
    fraction: publishing ? 0 : Math.min(0.99, proofFraction),
    steps: MARKET_SWAP_STEPS.map((step, index) => ({
      ...step,
      detail: index === 0 ? proofDetail : undefined,
    })),
    singleThread:
      proof?.status === "generating" ? proof.singleThreadReason : undefined,
  };
}

/**
 * A market swap from Submit onward, in the Swap page's panel: the trade and its terms as reviewed, and
 * under them its steps, from the proof to the balance, with the auction's and the expiry's
 * countdowns. Once filled, the fill's transaction; if it expires unfilled, where the funds are
 * and a way to try again.
 */
export function MarketSwapStatus({
  swap,
  preparation,
  close,
  tryAgain,
}: (
  | { swap: MarketSwap; preparation?: never }
  | {
      swap?: never;
      preparation: SwapPreparation;
    }
) & {
  close: () => void;
  /** Back to the ticket with the same trade, for a fresh quote. */
  tryAgain: () => void;
}) {
  const [clock, setClock] = useState(() => ({
    now: Date.now(),
    proofNow: performance.now(),
  }));
  const { now, proofNow } = clock;
  // Submitted when this mounted: the preparation's clock.
  const [startedAt] = useState(() => performance.now());
  const running = marketSwapRunning(swap, now);
  // Preparing or proving: the proof step's bar moves by the quarter second.
  const proving = Boolean(preparation && !preparation.publishing);
  useEffect(() => {
    if (!running && !proving) return;
    const tick = () =>
      setClock({ now: Date.now(), proofNow: performance.now() });
    tick();
    const timer = setInterval(tick, proving ? 250 : 500);
    return () => clearInterval(timer);
  }, [running, proving]);
  const { steps, active, failed, fraction, phase, singleThread } = swap
    ? { ...marketSwapSteps(swap, now), singleThread: undefined }
    : preparationSteps(preparation, proofNow, startedAt);
  const complete = active === steps.length;
  const outcome = swap && marketSwapOutcome(swap, now);
  const hash = swap?.fill?.transactionHash;
  const explorer = swap && transactionExplorerUrl(swap.chainId, hash);
  const short = hash && `${hash.slice(0, 10)}…${hash.slice(-8)}`;
  const status = (
    <div
      className="market-swap-status market-order-status"
      data-failed={failed || undefined}
    >
      {/* Read out when the phase changes; the ticking countdowns stay quiet. */}
      <p className="visually-hidden" role="status">
        {swap && phase
          ? say(marketSwapAnnouncement(phase, swap.sell.symbol))
          : say(steps[active]?.running ?? steps[active]?.title)}
      </p>
      <ReviewSteps steps={steps} active={active} failed={failed} />
      <SealProgress
        progress={((active + fraction) / steps.length) * 100}
        animateFromStart
        complete={complete}
        label={t("Transaction progress")}
        valueText={
          complete
            ? t("Swap complete")
            : failed
              ? t("Swap not filled")
              : (steps[active]?.running ?? steps[active]?.title)
        }
      />
      {singleThread && (
        <small className="proof-thread-note">
          {say(singleThreadText(singleThread))}
        </small>
      )}
      {preparation?.controls}
      <div className="market-order-update">
        {hash && (
          <p className="submission-transaction market-swap-transaction">
            <span>{t("Fill transaction")}</span>{" "}
            {explorer ? (
              <a
                href={explorer}
                target="_blank"
                rel="noopener noreferrer"
                title={hash}
              >
                <code>{short}</code>
                <ArrowUpRight size={14} aria-hidden="true" />
              </a>
            ) : (
              <code title={hash}>{short}</code>
            )}
          </p>
        )}
        {outcome && (
          <div className="market-swap-outcome">
            <strong>{say(outcome.text)}</strong>
            {outcome.why && <p>{say(outcome.why)}</p>}
          </div>
        )}
        {!hash && running && (
          <p className="fine-print market-swap-note">
            {t("Closing this doesn’t stop the swap.")}
          </p>
        )}
      </div>
    </div>
  );
  // Under the terms, where the review had its own button.
  const actions = swap && !running && (
    <div className="market-swap-actions">
      {outcome && (
        <button
          type="button"
          className="button primary full-width"
          onClick={tryAgain}
        >
          {t("Try again")}
        </button>
      )}
      <button
        type="button"
        className={`button ${outcome ? "secondary" : "primary"} full-width`}
        onClick={close}
      >
        {t("Done")}
      </button>
    </div>
  );
  const review = swap?.review ?? preparation?.review;
  return (
    <>
      {review ? (
        <ActionReview review={review} busy={!!preparation} progress={status} />
      ) : (
        status
      )}
      {actions || (
        <div aria-hidden="true" className="market-order-action-space" />
      )}
    </>
  );
}
