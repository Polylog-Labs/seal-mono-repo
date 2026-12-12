import type { IntentStatus } from "../intent-status";
import { intentStatusDetail, intentStatusTitle } from "../intent-status";
import { dateLocale, say, t } from "../../../shared/i18n/core";
import "./intent-progress.css";

/** Stages that mean the service hit a problem: the history is worth a look then. */
const TROUBLE = new Set<IntentStatus["stage"]>([
  "deferred",
  "rejected",
  "expired",
  "reverted",
  "superseded",
]);
/** More than one attempt, or a problem on the way: only then is the history offered. */
export function intentHadTrouble(status: IntentStatus) {
  return (
    (status.attempt ?? 0) > 1 ||
    status.reason !== undefined ||
    TROUBLE.has(status.stage) ||
    status.history.some(
      (event) => event.reason !== undefined || TROUBLE.has(event.stage),
    )
  );
}

export function IntentProgress({
  status,
  compact = false,
  submitting = false,
}: {
  status: IntentStatus;
  compact?: boolean;
  submitting?: boolean;
}) {
  const seen = new Set(status.history.map((event) => event.stage));
  const milestones = [
    { label: t("Process intent"), stages: ["received", "processing"] },
    {
      label: t("Solver pickup"),
      stages: ["queued", "picked_up", "simulating"],
    },
    { label: t("Execute"), stages: ["executing", "signed"] },
    { label: t("Confirm"), stages: ["broadcast", "confirming", "confirmed"] },
  ];
  const current = submitting
    ? 0
    : milestones.findIndex((step) => step.stages.includes(status.stage));
  const reached =
    current >= 0
      ? current
      : ([...status.history]
          .reverse()
          .map((event) =>
            milestones.findIndex((step) => step.stages.includes(event.stage)),
          )
          .find((index) => index >= 0) ?? -1);
  return (
    <div className="intent-progress" role="status" aria-live="polite">
      <strong>
        {submitting ? t("Submitting intent") : say(intentStatusTitle(status))}
      </strong>
      <p>
        {submitting
          ? t(
              "Sending your saved intent to the service. Waiting for it to acknowledge your order.",
            )
          : say(intentStatusDetail(status))}
      </p>
      {!compact && (
        <ol aria-label={t("Intent execution stages")}>
          {milestones.map((step, index) => (
            <li
              key={step.label}
              aria-current={
                index === current && !status.reconnecting ? "step" : undefined
              }
              className={
                index < reached &&
                step.stages.some((stage) =>
                  seen.has(stage as IntentStatus["stage"]),
                )
                  ? "is-complete"
                  : ""
              }
            >
              {step.label}
            </li>
          ))}
        </ol>
      )}
      {status.retryAt !== undefined && status.retryAt * 1000 > Date.now() && (
        <small>
          {t("Next retry after {time}.", {
            time: new Date(status.retryAt * 1000).toLocaleTimeString(
              dateLocale(),
            ),
          })}
        </small>
      )}
      {!compact && status.history.length > 1 && intentHadTrouble(status) && (
        <details className="intent-history">
          <summary>
            {(status.attempt ?? 0) > 1
              ? t("Execution history · Attempt {attempt}", {
                  attempt: status.attempt!,
                })
              : t("Execution history")}
          </summary>
          <ul>
            {status.history.map((event) => (
              <li key={event.revision}>
                <time dateTime={new Date(event.at * 1000).toISOString()}>
                  {new Date(event.at * 1000).toLocaleTimeString(
                    dateLocale(),
                  )}
                </time>
                <span>
                  {say(
                    intentStatusTitle({
                      ...status,
                      stage: event.stage,
                      reconnecting: false,
                    }),
                  )}
                  {event.reason && (
                    <small>
                      {" "}
                      —{" "}
                      {say(
                        intentStatusDetail({
                          ...status,
                          stage: event.stage,
                          reason: event.reason,
                          reconnecting: false,
                        }),
                      )}
                    </small>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
