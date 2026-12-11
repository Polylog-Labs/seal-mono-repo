import { useSyncExternalStore } from "react";
import type { TransferSyncSource } from "../sync-progress";
import { t } from "../../../shared/i18n/core";

/** Shared by Receive and transfer synchronization, including Dev previews. */
export function TransferDeliveryNotice({
  protocol,
  className = "fine-print",
}: {
  protocol: TransferSyncSource;
  className?: string;
}) {
  const progress = useSyncExternalStore(
    protocol.syncProgress.subscribe,
    protocol.syncProgress.getSnapshot,
  );
  const fileOnly =
    protocol.config.recoveryMode === "local" &&
    !protocol.config.transferDelivery;
  if (!fileOnly && progress.automaticDelivery !== "file") return null;
  return (
    <p className={className}>
      {t("Receive transfers by importing the sender’s encrypted file.")}
      {!fileOnly && ` ${t("Automatic delivery will retry in the background.")}`}
    </p>
  );
}
