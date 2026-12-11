import { say, t } from "../../../shared/i18n/core";
import { batchActionTitle } from "../batch-settlement";
import type { BatchWaitRow } from "../use-batch-waits";

/**
 * The account's batched actions still waiting, or just ended unsettled, above its Activity rows:
 * what each is, where it stands at the relayer, and what can be done — send it now on its own
 * transaction for the normal fee, or clear one that ended. A batched action never shows as
 * complete here: once it settles it leaves this list for the Activity rows.
 */
export function BatchWaits({
  rows,
  busy,
  hidden,
  sendNow,
  dismiss,
}: {
  rows: readonly BatchWaitRow[];
  busy: boolean;
  /** Balances are hidden: amounts show as dots. */
  hidden?: boolean;
  sendNow: (row: BatchWaitRow) => void;
  dismiss: (row: BatchWaitRow) => void;
}) {
  const listed = rows.filter((row) => row.wait !== "settled");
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
