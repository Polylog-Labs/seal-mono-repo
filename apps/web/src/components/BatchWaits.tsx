import { useEffect, useState } from "react";
import type { RelayBatchState } from "@seal-pool/sdk/stark";
import { en, plural, say, t } from "../../../shared/i18n/core";
import { aboutText, batchActionTitle } from "../batch-settlement";
import { batchQueueView } from "../batch-advice";
import { gweiText } from "../gas-level";
import type { BatchWaitRow } from "../use-batch-waits";

/** The waits a slot's card shows its queue for: before its batch is under way. */
const WAITING = ["waiting", "queued", "checking"];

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
 * shows its queue (`queue`, `GET /relay/batch`): how much of the batch is covered, how many wait,
 * the gas price that starts it, when it likely settles, and how long it has left.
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
    listed.some((row) => WAITING.includes(row.wait)),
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
            {WAITING.includes(row.wait) && (
              <QueueLine
                view={batchQueueView({
                  state: queue,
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

/** A waiting slot's queue: a bar of how much of the batch is covered, and what it means. */
function QueueLine({ view }: { view?: ReturnType<typeof batchQueueView> }) {
  if (!view) return null;
  const facts = [
    plural(view.waiting, "# waiting", "# waiting"),
    view.triggerGwei !== undefined &&
      t("starts at {gwei} gwei or less", { gwei: view.triggerGwei }),
    view.etaSeconds !== undefined &&
      say(en`likely in about ${aboutText(view.etaSeconds)}`),
    view.leftSeconds > 0
      ? say(en`${aboutText(view.leftSeconds)} left`)
      : t("its time is up"),
  ].filter(Boolean);
  return (
    <div className="activity-batch-queue">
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
      <small>
        {t("{percent}% covered", { percent: view.coveredPercent })} ·{" "}
        {facts.join(" · ")}
      </small>
    </div>
  );
}
