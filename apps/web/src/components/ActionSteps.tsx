import { useEffect, useState, type ReactNode } from "react";
import { ArrowUpRight } from "lucide-react";
import { ReviewSteps } from "./ReviewSteps";
import { SealProgress } from "./SealProgress";
import { proofView, singleThreadText } from "./proof-loading";
import type { ProofTiming } from "./ProofStatus";
import {
  actionFraction,
  actionRunning,
  actionSteps,
  type ActionProgress,
} from "../action-progress";
import { transactionExplorerUrl } from "../transaction-explorer";
import { say, t } from "../../../shared/i18n/core";
import "./market-swap.css";

/** Preparing's share of the proof step's own bar, as on the swap's steps. */
const PREPARE_STEP_SHARE = 25;

/** The running proof's share of its step, and what the step says meanwhile. */
function proofStep(
  progress: ActionProgress,
  proofs: readonly ProofTiming[],
  proofNow: number,
  startedAt: number,
) {
  const last = proofs[proofs.length - 1];
  // A later part of the action that has not reported its own proof yet: it is preparing.
  const proof =
    last && !(last.status === "complete" && progress.stage === "proving")
      ? last
      : undefined;
  const elapsed =
    proof?.status === "generating"
      ? Math.max(0, proofNow - proof.observedAt)
      : 0;
  const view = proof
    ? proofView({
        phase: proof.phase,
        elapsedMs:
          proof.phase !== "proving" && proofs.length === 1
            ? proofNow - startedAt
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
        elapsedMs: proofNow - startedAt,
        prepareShare: PREPARE_STEP_SHARE,
      });
  return {
    fraction: view.progress / 100,
    detail:
      proof?.status === "generating"
        ? proof.phase === "proving"
          ? t("{percent}% estimated", { percent: Math.floor(view.progress) })
          : t("Preparing proof…")
        : t("Preparing your request…"),
    singleThread:
      proof?.status === "generating" ? proof.singleThreadReason : undefined,
  };
}

/**
 * A private action from its confirmation on, as the swap's steps are shown: its proof on this
 * device, the relayer taking it (or the wallet signing it), its transaction, the chain's
 * confirmation and, for a payment to an address, its delivery. Each step says how long it took,
 * the running one what is happening, and a failed one why. `controls` are what can still be done
 * at this step (cancelling the proof while it runs); `actions` show once it failed.
 */
export function ActionSteps({
  progress,
  proofs,
  controls,
  actions,
}: {
  progress: ActionProgress;
  proofs: readonly ProofTiming[];
  controls?: ReactNode;
  actions?: ReactNode;
}) {
  const running = actionRunning(progress);
  const proving = running && progress.stage === "proving";
  const [clock, setClock] = useState(() => ({
    now: Date.now(),
    proofNow: performance.now(),
  }));
  const [startedAt] = useState(() => performance.now());
  useEffect(() => {
    if (!running) return;
    const tick = () =>
      setClock({ now: Date.now(), proofNow: performance.now() });
    tick();
    const timer = setInterval(tick, proving ? 250 : 1000);
    return () => clearInterval(timer);
  }, [running, proving]);
  const proof = proving
    ? proofStep(progress, proofs, clock.proofNow, startedAt)
    : undefined;
  const { steps, active, failed } = actionSteps(
    progress,
    clock.now,
    proof?.detail,
  );
  const complete = active >= steps.length;
  const hash = progress.transactionHash;
  const explorer = transactionExplorerUrl(progress.chainId, hash);
  const short = hash && `${hash.slice(0, 10)}…${hash.slice(-8)}`;
  // The relayer or the network holds it now: leaving the page doesn't stop it.
  const holding =
    running &&
    ["queued", "broadcast", "syncing", "delivering"].includes(progress.stage);
  return (
    <div
      className="market-swap-status action-steps"
      data-failed={failed || undefined}
    >
      {/* Read out when the step changes; the ticking durations stay quiet. */}
      <p className="visually-hidden" role="status">
        {complete
          ? t("Done")
          : say(
              failed
                ? (steps[active]?.detail ?? steps[active]?.title)
                : (steps[active]?.running ?? steps[active]?.title),
            )}
      </p>
      <ReviewSteps steps={steps} active={active} failed={failed} />
      <SealProgress
        progress={actionFraction(progress, proof?.fraction) * 100}
        animateFromStart
        complete={complete}
        label={t("Transaction progress")}
        valueText={
          complete
            ? t("Done")
            : failed
              ? t("Stopped")
              : (steps[active]?.running ?? steps[active]?.title)
        }
      />
      {proof?.singleThread && (
        <small className="proof-thread-note">
          {say(singleThreadText(proof.singleThread))}
        </small>
      )}
      {controls}
      {hash && (
        <p className="submission-transaction market-swap-transaction">
          <span>{t("Transaction hash")}</span>{" "}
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
      {holding && (
        <p className="fine-print market-swap-note">
          {t("Closing this page doesn’t stop it.")}
        </p>
      )}
      {failed && actions && (
        <div className="market-swap-actions">{actions}</div>
      )}
    </div>
  );
}
