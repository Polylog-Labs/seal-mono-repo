import { useState } from "react";
import { Layers } from "lucide-react";
import { ActionSteps } from "./ActionSteps";
import type { ProofTiming } from "./ProofStatus";
import { actionSteps, type ActionProgress } from "../action-progress";
import { say, t } from "../../../shared/i18n/core";
import "./combine-notes.css";

/**
 * A received payment being collected on its own (auto-collect.ts), in one line: the step it is at,
 * and its steps under "Show steps". Nothing else on the page waits for it, and nothing opens.
 */
export function AutoCollectStatus({
  progress,
  proofs,
}: {
  progress?: ActionProgress;
  proofs: readonly ProofTiming[];
}) {
  const [open, setOpen] = useState(false);
  const { steps, active } = progress
    ? actionSteps(progress)
    : { steps: [], active: 0 };
  const step = steps[active];
  return (
    <section
      className="panel combine-notes auto-collect-status"
      aria-label={t("Collecting a received payment")}
    >
      <div className="combine-notes-head">
        <span className="combine-notes-icon" aria-hidden="true">
          <Layers size={18} />
        </span>
        <div>
          <h2>{t("Collecting a received payment")}</h2>
          <p role="status">
            {step
              ? say(step.running ?? step.title)
              : t("Preparing your request…")}
          </p>
        </div>
        {progress && (
          <button
            type="button"
            className="text-button auto-collect-toggle"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            {open ? t("Hide steps") : t("Show steps")}
          </button>
        )}
      </div>
      {open && progress && <ActionSteps progress={progress} proofs={proofs} />}
    </section>
  );
}
