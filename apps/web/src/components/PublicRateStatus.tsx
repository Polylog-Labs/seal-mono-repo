import { Clock3, RefreshCw } from "lucide-react";
import type { PublicRate } from "../public-rates";
import { RATE_FRESH_AGE } from "../preview/rate-cache";
import { t } from "../../../shared/i18n/core";

/** These timestamps describe public reference rates, never account synchronization. */
export function PublicRateStatus({
  rates,
  expected,
  loading,
  online,
  now,
  retry,
}: {
  rates: PublicRate[];
  expected: number;
  loading: boolean;
  online: boolean;
  now: number;
  retry: () => void;
}) {
  const updatedAt = rates.length
    ? Math.min(...rates.map((rate) => rate.fetchedAt))
    : undefined;
  const stale = updatedAt !== undefined && now - updatedAt >= RATE_FRESH_AGE;
  const complete = rates.length === expected && expected > 0;
  const current = complete && !stale;
  const age =
    updatedAt === undefined
      ? ""
      : now - updatedAt < 60_000
        ? t("Updated just now.")
        : t("Updated {minutes} min ago.", {
            minutes: Math.max(1, Math.floor((now - updatedAt) / 60_000)),
          });
  const label = !online
    ? t("Reference rates paused")
    : stale
      ? t("Showing saved rates")
      : current
        ? t("Live reference rates")
        : loading
          ? t("Loading reference rates")
          : rates.length
            ? t("Some rates are unavailable")
            : t("Rates temporarily unavailable");
  return (
    <div
      className={`rate-notice public-rate-status ${current && online ? "is-current" : ""}`}
    >
      <Clock3 size={15} aria-hidden="true" />
      <div className="public-rate-status-copy">
        <span role="status">{label}</span>
        <small>
          {age ? `${age} ` : ""}
          {!online
            ? t("Updates resume when you reconnect.")
            : !complete && !loading
              ? rates.length
                ? t("Available rates remain visible.")
                : t("Please try again in a moment.")
              : t("APYs are variable.")}
        </small>
      </div>
      <button
        className="text-button"
        disabled={loading || !online}
        onClick={retry}
      >
        <RefreshCw
          size={14}
          aria-hidden="true"
          className={loading ? "rate-refreshing" : undefined}
        />
        {loading
          ? t("Updating…")
          : current
            ? t("Refresh rates")
            : t("Retry rates")}
      </button>
    </div>
  );
}
