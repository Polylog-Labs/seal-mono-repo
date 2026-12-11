import { useEffect, useState } from "react";
import type { RelayBatchState } from "@seal-pool/sdk/stark";
import { en, plural, say, t } from "../../../shared/i18n/core";
import {
  aboutText,
  batchActionTitle,
  isPendingBatchWait,
  UNDER_WAY_BATCH_WAITS,
} from "../batch-settlement";
import { batchQueueView } from "../batch-advice";
import { gweiText } from "../gas-level";
import type { BatchWaitRow } from "../use-batch-waits";

/** Now in Unix seconds, ticking every `everyMs` while `ticking`. */
function useNow(everyMs: number, ticking: boolean) {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(
      () => setNow(Math.floor(Date.now() / 1000)),
      everyMs,
    );
    return () => clearInterval(timer);
  }, [everyMs, ticking]);
  return now;
}

/**
 * The account's batched actions still waiting, or just ended unsettled, above its Activity rows:
 * what each is, where it stands at the relayer, and what can be done — send it now on its own
 * transaction for the normal fee, or clear one that ended. A batched action never shows as
 * complete here: once it settles it leaves this list for the Activity rows. One still waiting
 * or in a batch under way shows how many other proofs share its batch and when it times out; one
 * still waiting also shows its queue (`queue`, `GET /relay/batch`): how much of the batch is
 * covered, the gas price that starts it and when it likely settles.
 */
export function BatchWaits({
  rows,
  busy,
  hidden,
  queue,
  sendNow,
  dismiss,
}: {
  rows: readonly BatchWaitRow[];
  busy: boolean;
  /** Balances are hidden: amounts show as dots. */
  hidden?: boolean;
  /** The relayer's queue now, while a slot waits. */
  queue?: RelayBatchState;
  sendNow: (row: BatchWaitRow) => void;
  dismiss: (row: BatchWaitRow) => void;
}) {
  const listed = rows.filter((row) => row.wait !== "settled");
  const now = useNow(
    15_000,
    listed.some((row) => isPendingBatchWait(row.wait)),
  );
  if (!listed.length) return null;
  return (
    <ul className="activity-batch-waits" aria-label={t("Waiting in a batch")}>
      {listed.map((row) => {
        const title =
          row.label?.title ?? batchActionTitle(row.record.operation);
        return (
          <li key={row.id} data-batch={row.id} data-wait={row.wait}>
            <div className="activity-batch-head">
              <strong>{say(title)}</strong>
              {row.label && (
                <span className="activity-batch-amount">
                  {hidden ? "••••" : say(row.label.amount)}
                </span>
              )}
              <span
                className={`account-activity-status${row.view.tone === "done" ? "" : " is-pending"}`}
                role="status"
              >
                {say(row.view.label)}
              </span>
            </div>
            <p>{row.view.text.map((sentence) => say(sentence)).join(" ")}</p>
            {isPendingBatchWait(row.wait) && (
              <QueueLine
                until={row.until}
                view={batchQueueView({
                  state: queue,
                  stage: UNDER_WAY_BATCH_WAITS.includes(row.wait)
                    ? "under-way"
                    : "queued",
                  deadline: Number(row.record.deadline),
                  tier: row.label?.tier,
                  window: row.label?.window,
                  now,
                  gwei: gweiText,
                })}
              />
            )}
            {(row.view.sendNow || row.view.dismiss) && (
              <div className="activity-batch-actions">
                {row.view.sendNow && (
                  <button
                    type="button"
                    className="button secondary"
                    disabled={busy}
                    onClick={() => sendNow(row)}
                  >
                    {t("Send now")}
                  </button>
                )}
                {row.view.dismiss && (
                  <button
                    type="button"
                    className="text-button"
                    disabled={busy}
                    onClick={() => dismiss(row)}
                  >
                    {t("Dismiss")}
                  </button>
                )}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * A pending slot's batch: the other proofs in it and when it times out, and while it still waits,
 * a bar of how much of the batch is covered and what starts it.
 */
function QueueLine({
  view,
  until,
}: {
  view: ReturnType<typeof batchQueueView>;
  until: string;
}) {
  const facts = [
    view.others !== undefined &&
      (view.others === 0
        ? t("no other proofs in its batch yet")
        : plural(
            view.others,
            "# other proof in its batch",
            "# other proofs in its batch",
          )),
    view.triggerGwei !== undefined &&
      t("starts at {gwei} gwei or less", { gwei: view.triggerGwei }),
    view.etaSeconds !== undefined &&
      say(en`likely in about ${aboutText(view.etaSeconds)}`),
    view.leftSeconds > 0
      ? say(en`times out at ${until}, in ${aboutText(view.leftSeconds)}`)
      : t("its time is up"),
  ].filter(Boolean);
  return (
    <div className="activity-batch-queue">
      {view.coveredPercent !== undefined && (
        <div
          className="activity-batch-coverage"
          role="meter"
          aria-label={t("Batch covered")}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={view.coveredPercent}
          aria-valuetext={t("{percent}% covered", {
            percent: view.coveredPercent,
          })}
        >
          <span style={{ width: `${view.coveredPercent}%` }} />
        </div>
      )}
      <small>
        {[
          view.coveredPercent !== undefined &&
            t("{percent}% covered", { percent: view.coveredPercent }),
          ...facts,
        ]
          .filter(Boolean)
          .join(" · ")}
      </small>
    </div>
  );
}
