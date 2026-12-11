import { useEffect, useId, useState, useSyncExternalStore } from "react";
import { ChevronDown, RefreshCw } from "lucide-react";
import type { SyncProgress, TransferSyncSource } from "../sync-progress";
import { formatUtcDateTime } from "../date-time";
import { TransferDeliveryNotice } from "./TransferDeliveryNotice";
import { en, plural, say, t } from "../../../shared/i18n/core";
import "./transfer-sync-status.css";

const labels: Record<SyncProgress["phase"], string> = {
  idle: en("Waiting to synchronize"),
  head: en("Checking current block"),
  blocks: en("Reading blocks"),
  recovery: en("Recovering account records"),
  delivery: en("Checking private transfers"),
  reconcile: en("Reconciling transactions"),
  saving: en("Saving account"),
  ready: en("Up to date"),
  incomplete: en("Sync incomplete"),
  error: en("Synchronization delayed"),
};
export function TransferSyncStatus({
  protocol,
  retry,
}: {
  protocol: TransferSyncSource;
  retry: () => void;
}) {
  const progress = useSyncExternalStore(
    protocol.syncProgress.subscribe,
    protocol.syncProgress.getSnapshot,
  );
  const detailsId = useId();
  const [expanded, setExpanded] = useState(false);
  const working = !["idle", "ready", "incomplete", "error"].includes(
    progress.phase,
  );
  const fileOnly =
    protocol.config.recoveryMode === "local" &&
    !protocol.config.transferDelivery;
  const delayed = ["incomplete", "error"].includes(progress.phase);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!working || !expanded) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [working, expanded]);
  const block = (value?: number) =>
    value === undefined ? t("Not available") : value.toLocaleString();
  const elapsed = Math.max(
    0,
    Math.floor((now - (progress.startedAt ?? now)) / 1000),
  );
  const left =
    progress.scannedThrough !== undefined && progress.targetBlock !== undefined
      ? Math.max(0, progress.targetBlock - progress.scannedThrough)
      : undefined;
  return (
    <section
      className="transfer-sync-status"
      aria-label={t("Transfer synchronization")}
      data-phase={progress.phase}
    >
      <div className="transfer-sync-row">
        <strong role="status">
          <span
            className={working ? "spinner" : "transfer-sync-dot"}
            aria-hidden="true"
          />
          {progress.phase === "ready" &&
          (fileOnly || progress.automaticDelivery === "file")
            ? t("Blockchain scanned")
            : say(labels[progress.phase])}
        </strong>
        <div className="transfer-sync-actions">
          <button
            type="button"
            className="text-button"
            disabled={working}
            onClick={retry}
          >
            <RefreshCw size={14} aria-hidden="true" /> {t("Sync now")}
          </button>
          <button
            type="button"
            className="text-button transfer-sync-toggle"
            aria-expanded={expanded}
            aria-controls={detailsId}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? t("Hide details") : t("Sync details")}
            <ChevronDown size={14} aria-hidden="true" />
          </button>
        </div>
      </div>
      <TransferDeliveryNotice
        protocol={protocol}
        className="transfer-sync-message"
      />
      {delayed && (
        <p className="transfer-sync-message">
          {progress.phase === "incomplete"
            ? t(
                "Some account or transfer data is unavailable. Sync again to check for updates.",
              )
            : t("The network check could not finish. Try syncing again.")}{" "}
          {t(
            "Saved transfers are still shown. You can use Receive to import a private transfer file.",
          )}
        </p>
      )}
      <div id={detailsId} className="transfer-sync-details" hidden={!expanded}>
        {progress.failedPhase && (
          <p>
            {t("Last step: {step}", {
              step: say(labels[progress.failedPhase]),
            })}
          </p>
        )}
        {progress.error && <p>{say(progress.error)}</p>}
        <dl>
          {[
            [
              t("Last block synced"),
              progress.lastSyncedBlock === undefined
                ? t("Not synced yet")
                : block(progress.lastSyncedBlock),
            ],
            [
              progress.phase === "error"
                ? t("Current block (last observed)")
                : t("Current block"),
              block(progress.currentBlock),
            ],
            [t("Blocks read through"), block(progress.scannedThrough)],
            [t("Scan target"), block(progress.targetBlock)],
          ].map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        {working && progress.startedAt && (
          <p>
            {plural(
              elapsed,
              "Elapsed: {seconds} seconds",
              "Elapsed: {seconds} seconds",
              { seconds: elapsed },
            )}
            {left !== undefined
              ? ` · ${plural(left, "{blocks} blocks left to read", "{blocks} blocks left to read", { blocks: left.toLocaleString() })}`
              : ""}
          </p>
        )}
        {progress.headObservedAt && (
          <p>
            {t(
              "Network head last observed {time}. It may advance while this scan runs.",
              {
                time: formatUtcDateTime(progress.headObservedAt / 1000),
              },
            )}
          </p>
        )}
        <p>
          {t(
            "Transfers are checked when you open your account and every five minutes. Use Sync now to check sooner.",
          )}
        </p>
      </div>
    </section>
  );
}
