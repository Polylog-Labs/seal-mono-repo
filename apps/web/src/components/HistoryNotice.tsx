import { Info } from "lucide-react";
import { t } from "../../../shared/i18n/core";
import { useHistoryNotice } from "../pool-history";
import "./account-sync-notice.css";

/** Says when a relayer's copy of the pool's history was refused, or can't be checked. */
export function HistoryNotice({ openSettings }: { openSettings: () => void }) {
  const { rejected, unconfirmed } = useHistoryNotice();
  if (!unconfirmed && rejected === undefined) return null;
  return (
    <aside
      className="account-sync-notice account-sync-compact"
      role="status"
      aria-label={t("Pool history")}
    >
      <Info size={16} aria-hidden="true" />
      <span>
        {unconfirmed
          ? t(
              "Your balance comes from a relayer’s copy of the pool’s history. Your notes were checked against the pool, but your RPC doesn’t keep logs old enough to check the rest. Add one that does in Settings.",
            )
          : rejected
            ? t(
                "A relayer’s history didn’t match the chain ({rejected}). It was replaced by your RPC’s.",
                { rejected },
              )
            : t(
                "A relayer’s history didn’t match the chain. It was replaced by your RPC’s.",
              )}
      </span>
      <button type="button" className="text-button" onClick={openSettings}>
        {t("Settings")}
      </button>
    </aside>
  );
}
