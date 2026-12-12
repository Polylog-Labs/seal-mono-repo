import { Check, Circle } from "lucide-react";
import { SealProgress } from "./SealProgress";
import type { DepositStep, SubmittedTransaction } from "../types";
import { say, t } from "../../../shared/i18n/core";

export function DepositProgress({
  step,
  transactions,
  busy,
  progress,
  error,
}: {
  step?: DepositStep;
  transactions: SubmittedTransaction[];
  busy: boolean;
  progress: string;
  error: string;
}) {
  const pending =
    step &&
    transactions.some((tx) => tx.kind === step.kind && tx.status === "pending");
  return (
    <div
      className={`deposit-progress${busy ? " is-loading" : ""}`}
      aria-live="polite"
    >
      {busy && <SealProgress label={t("Deposit in progress")} />}
      <div>
        <div className="deposit-step-heading">
          {!busy && (error ? <Circle size={18} /> : <Check size={18} />)}
          <strong>
            {step
              ? `${step.step}/${step.total} — ${pending ? (step.kind === "approval" ? t("Pending approval") : t("Pending deposit")) : say(step.label)}`
              : busy
                ? t("Preparing deposit")
                : t("Ready to deposit")}
          </strong>
        </div>
        <p>
          {say(error) ||
            (pending
              ? t(
                  "Waiting for network confirmation. You do not need to submit again.",
                )
              : busy
                ? say(progress)
                : t(
                    "Review the amount and fees, then continue to authorize your deposit.",
                  ))}
        </p>
      </div>
    </div>
  );
}
