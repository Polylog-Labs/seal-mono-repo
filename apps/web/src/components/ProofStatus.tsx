import { useEffect, useLayoutEffect, useState } from "react";
import { ProofLoading } from "./ProofLoading";
import { singleThreadText } from "./proof-loading";
import { Check, Clock3, LoaderCircle } from "lucide-react";
import type { ProofProgress } from "../types";
import type { SubmissionPhase } from "../submission-control";
import { plural, say, t } from "../../../shared/i18n/core";

export type ProofTiming = ProofProgress & { observedAt: number };
export function ProofStatus({
  proofs = [],
  deposit: _deposit = false,
  preparing = false,
  phase,
  compact = false,
  startedAt,
  total,
  detail,
}: {
  proofs?: ProofTiming[];
  deposit?: boolean;
  preparing?: boolean;
  phase?: SubmissionPhase;
  compact?: boolean;
  startedAt?: number;
  /** Proofs the action runs, when more than one: one progress counts them all. */
  total?: number;
  /** What is happening between two proofs, under the progress. */
  detail?: string;
}) {
  const [now, setNow] = useState(performance.now());
  const [preparationStarted, setPreparationStarted] = useState(startedAt);
  const hasProofs = proofs.length > 0;
  const generating = preparing || proofs.some((p) => p.status === "generating");
  const parts = total !== undefined && total > 1 ? total : undefined;
  const complete = proofs.filter((p) => p.status === "complete").length;
  const failed = proofs.some((p) => p.status === "failed");
  // Between two proofs of one action: the first is in, the next has not started.
  const between =
    parts !== undefined && !generating && !failed && complete < parts;
  useLayoutEffect(() => {
    // Clearing the previous proofs starts a new attempt. Keep this origin when
    // the first worker report arrives so preparation and proving share a clock.
    if (!hasProofs)
      setPreparationStarted(
        preparing ? (startedAt ?? performance.now()) : undefined,
      );
  }, [hasProofs, preparing, startedAt]);
  // The clock runs while a proof is made and through the wait between two: the time never
  // stops while the action is still under way.
  const running = generating || between;
  useEffect(() => {
    if (!running) return;
    setNow(performance.now());
    const timer = setInterval(() => setNow(performance.now()), 250);
    return () => clearInterval(timer);
  }, [running]);
  if (phase === "submitting" || phase === "confirming") return null;
  if (!proofs.length && !preparing) return null;
  const proofMs =
    proofs.reduce(
      (sum, p) =>
        sum +
        p.elapsedMs +
        (p.status === "generating" ? Math.max(0, now - p.observedAt) : 0),
      0,
    ) +
    // The wait since the last proof came in, while the next one's balance is prepared.
    (between && proofs.length
      ? Math.max(0, now - Math.max(...proofs.map((p) => p.observedAt)))
      : 0);
  const ms = Math.max(
    proofMs,
    preparationStarted === undefined
      ? 0
      : Math.max(now, ...proofs.map((proof) => proof.observedAt)) -
          preparationStarted,
  );
  const current = proofs.find((proof) => proof.status === "generating");
  // Preparing the action and readying the prover fill the bar's first share (`proofView`), on
  // one clock from when preparation began; proving fills the rest.
  const provingMs =
    current?.provingElapsedMs !== undefined
      ? current.provingElapsedMs + Math.max(0, now - current.observedAt)
      : undefined;
  // The first proof of several prepares on the action's clock too, as before its first report,
  // so the bar does not step back when that report arrives.
  const proofMsSoFar =
    current &&
    (current.phase === "proving" || (parts !== undefined && complete > 0))
      ? // One proof's own time, not the action's so far.
        current.elapsedMs + Math.max(0, now - current.observedAt)
      : ms;
  const label = failed
    ? t("Proof generation stopped")
    : between
      ? t("Private proof {complete} of {parts} ready", { complete, parts })
      : plural(complete, "Private proof ready", "# private proofs ready");
  const seconds = (ms / 1000).toFixed(1);
  const timing =
    parts !== undefined && generating
      ? t("Elapsed: {seconds} s · proof {current} of {parts}", {
          seconds,
          current: Math.min(complete + 1, parts),
          parts,
        })
      : generating && complete > 0
        ? t("Elapsed: {seconds} s · {complete} complete", { seconds, complete })
        : generating || between
          ? t("Elapsed: {seconds} s", { seconds })
          : t("Preparation and local proof verification: {seconds} s", {
              seconds,
            });
  // One indicator for the proof: its bar from the start to the verified proof, with the time
  // under it. Only a proof that stopped, which has no bar, says so on a line of its own.
  const bar = !failed && (generating || between || complete > 0);
  return (
    <div className="proof-feedback">
      {!bar && (
        <div
          className={`proof-status ${!generating && !failed ? "proof-ready" : ""}`}
        >
          {generating ? (
            <LoaderCircle size={16} className="spin" aria-hidden="true" />
          ) : !failed ? (
            <Check size={16} />
          ) : (
            <Clock3 size={16} />
          )}
          <span>
            <strong>{label}</strong>
            <small>{timing}</small>
          </span>
        </div>
      )}
      {bar && (
        <ProofLoading
          timing={
            // The bar names the proof's own step; what is done of the action goes with the time.
            between || (!generating && complete > 0)
              ? `${label} · ${timing}`
              : timing
          }
          compact={compact}
          preparing={preparing && !current}
          elapsedMs={proofMsSoFar}
          provingElapsedMs={provingMs}
          estimatedComputeMs={current?.estimatedComputeMs}
          complete={!generating && !between && complete > 0}
          part={
            parts !== undefined
              ? { done: complete, total: parts, waiting: between }
              : undefined
          }
          waitingCaption={detail}
          phase={current?.phase}
        />
      )}
      {generating && current?.singleThreadReason && (
        // The STARK prover shares its work across threads when it can; this says why it can't.
        <small className="proof-thread-note">
          {say(singleThreadText(current.singleThreadReason))}
        </small>
      )}
    </div>
  );
}
