import { say, t } from "../../../../shared/i18n/core";
import type { Reading } from "../../gas-station/fee-reading";

export function FeeCard({
  icon,
  title,
  reading,
  rows,
}: {
  icon: React.ReactNode;
  title: string;
  reading: Reading<{ block: number }>;
  rows?: [string, string][];
}) {
  const tone =
    reading.state === "ok"
      ? reading.cached
        ? "unknown"
        : "good"
      : reading.state === "loading"
        ? "unknown"
        : "bad";
  return (
    <article className={`panel status-card is-${tone}`}>
      <header>
        <span className="status-card-icon" aria-hidden="true">
          {icon}
        </span>
        <h3>{title}</h3>
        <span className="status-state">
          <span className="status-dot" />
          {reading.state === "ok"
            ? reading.cached
              ? t("Saved block {block}", {
                  block: reading.value.block.toLocaleString("en-US"),
                })
              : t("As of block {block}", {
                  block: reading.value.block.toLocaleString("en-US"),
                })
            : reading.state === "loading"
              ? t("Checking")
              : t("Unavailable")}
        </span>
      </header>
      {reading.state === "unavailable" ? (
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
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      )}
    </article>
  );
}
