import { Info } from "lucide-react";
import { useSyncExternalStore } from "react";
import { SLOW_ACCOUNT_CHECK_MS } from "../account-polling";
import type { SyncProgressStore } from "../sync-progress";
import { say, t } from "../../../shared/i18n/core";
import "./account-sync-notice.css";

const noProgress = () => undefined;
const noSubscription = () => () => {};

/** Ordinary background checks are silent. Outages never move account content. */
export function AccountSyncNotice({
  error,
  started,
  now,
  hasSavedState,
  syncProgress,
  retry,
}: {
  error: string;
  started: number;
  now: number;
  hasSavedState: boolean;
  syncProgress?: SyncProgressStore;
  retry: () => void;
}) {
  const progress = useSyncExternalStore(
    syncProgress?.subscribe ?? noSubscription,
    syncProgress?.getSnapshot ?? noProgress,
  );
  // A long scan is healthy while it advances through blocks and recovery.
  // Warn about a stalled step, rather than the total duration of the scan.
  const lastProgress = Math.max(started, progress?.updatedAt ?? started);
  const finished = progress && ["ready", "incomplete"].includes(progress.phase);
  if (
    !error &&
    !(started > 0 && !finished && now - lastProgress >= SLOW_ACCOUNT_CHECK_MS)
  )
    return null;
  if (hasSavedState)
    return (
      <aside
        className="account-sync-notice account-sync-compact"
        role="status"
        aria-label={t("Account synchronization")}
      >
        <Info size={16} aria-hidden="true" />
        <details>
          <summary>
            {started
              ? t("Saved balances shown · refreshing")
              : t("Saved balances shown · refresh delayed")}
          </summary>
          <p>
            {t(
              "Your last saved balances and transfers remain available. We’ll update them when the network responds.",
            )}
          </p>
          {error && <p className="sync-connection-details">{say(error)}</p>}
        </details>
        <button
          type="button"
          onClick={retry}
          className="text-button"
          disabled={started > 0}
        >
          {started ? t("Retrying…") : t("Retry sync")}
        </button>
      </aside>
    );
  return (
    <aside
      className="account-notice account-sync-notice"
      role="status"
      aria-label={t("Account synchronization")}
    >
      <Info size={18} />
      <div>
        <strong>
          {error
            ? t("Account refresh delayed")
            : t("Network check is taking longer than usual")}
        </strong>
        <p>
          {hasSavedState
            ? t(
                "Your saved balances and transfers are still shown. We’ll update them when the network responds.",
              )
            : t(
                "Your account is saved on this device. We’re waiting for the network to confirm its balances and transfers.",
              )}
        </p>
        {error && (
          <details>
            <summary>{t("Connection details")}</summary>
            {say(error)}
          </details>
        )}
        <button onClick={retry} className="text-button" disabled={started > 0}>
          {started ? t("Retrying…") : t("Retry sync")}
        </button>
      </div>
    </aside>
  );
}
