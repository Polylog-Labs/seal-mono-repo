import { Check, CircleAlert, LoaderCircle } from "lucide-react";
import { say, t } from "../../../shared/i18n/core";
import "./review-steps.css";

export interface ReviewStep {
  /** The step done, in the past tense: "Proof generated". */
  title: string;
  /** While it runs, or where it stopped: "Generating proof". Defaults to `title`. */
  running?: string;
  /** Before it starts: "Generate proof". Defaults to `title`. */
  waiting?: string;
  detail?: string;
}

/**
 * The steps one confirmation runs, in order, such as preparing the balance and
 * then placing the order. With `active`, each step shows whether it is done,
 * running or waiting; with `failed` too, the active step is the one that failed.
 */
export function ReviewSteps({
  steps,
  active,
  failed = false,
}: {
  steps: readonly ReviewStep[];
  /** Index of the running step, or -1 while every step is waiting. */
  active?: number;
  /** The active step failed: it stops there. */
  failed?: boolean;
}) {
  return (
    <ol className="review-steps" aria-label={t("Steps")}>
      {steps.map((step, index) => {
        const state =
          active === undefined
            ? undefined
            : index < active
              ? "done"
              : index === active
                ? failed
                  ? "failed"
                  : "running"
                : "waiting";
        const title =
          state === "done"
            ? step.title
            : state === "running" || state === "failed"
              ? (step.running ?? step.title)
              : (step.waiting ?? step.title);
        return (
          <li key={step.title} data-state={state}>
            <span className="review-step-marker" aria-hidden="true">
              {state === "done" ? (
                <Check size={13} />
              ) : state === "failed" ? (
                <CircleAlert size={13} />
              ) : state === "running" ? (
                <LoaderCircle size={13} className="review-step-spin" />
              ) : (
                index + 1
              )}
            </span>
            <span className="review-step-text">
              <strong>
                {say(title)}
                {state && (
                  <span className="visually-hidden">
                    {state === "done"
                      ? t(", done")
                      : state === "failed"
                        ? t(", failed")
                        : state === "running"
                          ? t(", in progress")
                          : t(", waiting")}
                  </span>
                )}
              </strong>
              {step.detail && <small>{say(step.detail)}</small>}
            </span>
          </li>
        );
      })}
    </ol>
  );
}
