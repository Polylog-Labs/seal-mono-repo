import { say, t } from "../../../../shared/i18n/core";
import type { Reading } from "../../gas-station/fee-reading";
import { FinancialValue } from "../FinancialValue";

export function FeeCard({
  icon,
  title,
  reading,
  rows,
  skeletonOnError = false,
}: {
  icon: React.ReactNode;
  title: string;
  reading: Reading<{ block: number }>;
  rows?: [string, string | undefined][];
  /** Keep the fee rows in place while waiting for a successful poll. */
  skeletonOnError?: boolean;
}) {
  const failed = reading.state === "unavailable" && !skeletonOnError;
  const tone =
    reading.state === "ok" && !reading.cached
      ? "good"
      : failed
        ? "bad"
        : "unknown";
  return (
    <article className={`panel status-card is-${tone}`}>
      <header>
        <span className="status-card-icon" aria-hidden="true">
          {icon}
        </span>
        <h3>{title}</h3>
        <span
          className="status-state"
          title={
            skeletonOnError && reading.state === "unavailable"
              ? say(reading.reason)
              : undefined
          }
        >
          <span className="status-dot" />
          {reading.state === "ok"
            ? reading.cached
              ? t("Saved block {block}", {
                  block: reading.value.block.toLocaleString("en-US"),
                })
              : t("As of block {block}", {
                  block: reading.value.block.toLocaleString("en-US"),
                })
            : failed
              ? t("Unavailable")
              : t("Checking")}
        </span>
      </header>
      {failed ? (
        <p className="gas-card-copy">
          {t("{reason}. No estimate is shown.", {
            reason: say(reading.reason),
          })}
        </p>
      ) : (
        <dl>
          {(rows ?? [[t("Fees"), "—"]]).map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value ?? <FinancialValue loading />}</dd>
            </div>
          ))}
        </dl>
      )}
    </article>
  );
}
