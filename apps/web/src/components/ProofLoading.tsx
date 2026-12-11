import { SealProgress } from "./SealProgress";
import type { ProofProgress } from "../types";
import { proofView } from "./proof-loading";
import { en, say, t } from "../../../shared/i18n/core";

/**
 * Shared by account actions, private swaps and standalone proof benchmarks. One bar for the
 * proof: preparing it fills a small first share, proving the rest (`proofView`). It is the proof
 * screen's only progress indicator (`ProofStatus`).
 */
export function ProofLoading({
  elapsedMs,
  provingElapsedMs,
  estimatedComputeMs,
  complete = false,
  preparing = false,
  phase,
  compact = false,
  part,
  waitingCaption,
  timing,
}: {
  /** Time since this proof (or, before it starts, the action) began. */
  elapsedMs: number;
  /** Time since proving began, once it has. */
  provingElapsedMs?: number;
  estimatedComputeMs?: number;
  complete?: boolean;
  /** No proof has started yet: the action is being prepared. */
  preparing?: boolean;
  phase?: ProofProgress["phase"];
  compact?: boolean;
  /** One of several proofs: the bar shows them all as one, `done` of `total` finished. With
   * `waiting`, none is running: the next waits on the one before it to land. */
  part?: { done: number; total: number; waiting?: boolean };
  /** The caption while `part.waiting`. */
  waitingCaption?: string;
  /** Under the caption: how long it has taken, and which proof of several. */
  timing?: string;
}) {
  const view = proofView({
    phase,
    preparing,
    elapsedMs,
    provingElapsedMs,
    estimatedComputeMs,
    complete,
  });
  const own = part?.waiting && !complete ? 0 : view.progress;
  const progress =
    part && !complete
      ? Math.min(
          100,
          (Math.min(part.done, part.total) * 100 + own) / part.total,
        )
      : own;
  const label =
    part?.waiting && !complete ? en("Getting your balance ready") : view.label;
  const caption = part?.waiting
    ? waitingCaption ||
      en(
        "The first proof is in. The next one starts once your balance is ready.",
      )
    : view.caption;
  const percent = Math.floor(progress);
  const estimated = !complete && !part?.waiting && view.estimated;
  return (
    <div
      className={`proof-loading${part?.waiting && !complete ? " proof-loading-waiting" : ""}`}
    >
      <div className="proof-progress-label">
        <span>{say(label)}</span>
        <strong>
          {estimated ? t("{percent}% estimated", { percent }) : `${percent}%`}
        </strong>
      </div>
      <SealProgress
        progress={progress}
        complete={complete}
        label={complete ? say(label) : t("Estimated proof progress")}
        valueText={
          complete
            ? t("100% · Proof verified")
            : estimated
              ? t("{percent}% estimated · {caption}", {
                  percent,
                  caption: say(caption),
                })
              : `${percent}% · ${say(caption)}`
        }
      />
      {!complete && !compact && (
        <p className="proof-progress-caption">{say(caption)}</p>
      )}
      {timing && <p className="proof-progress-timing">{timing}</p>}
    </div>
  );
}
