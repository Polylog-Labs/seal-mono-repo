import { ReviewSteps } from "./ReviewSteps";
import { depositSteps, type DepositTracker } from "../deposit-stages";

/**
 * A deposit's stages, as the swap page lists its steps: the running stage says
 * what is happening in a sentence (`detail`), and a failed one is marked.
 */
export function DepositSteps({
  tracker,
  detail,
}: {
  tracker: DepositTracker;
  detail?: string;
}) {
  const { steps, active } = depositSteps(tracker);
  return (
    <div className="deposit-steps" role="status" aria-live="polite">
      <ReviewSteps
        steps={steps.map((step, index) =>
          index === active && detail && !tracker.failed
            ? { ...step, detail }
            : step,
        )}
        active={active}
        failed={tracker.failed}
      />
    </div>
  );
}
