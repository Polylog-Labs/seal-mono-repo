import { Fuel } from "lucide-react";
import { highGas, type GasLevel } from "../gas-level";
import { t } from "../../../shared/i18n/core";
import "./gas-level-notice.css";

/** Shared by the Gas page and transaction reviews. No warning without a reliable median. */
export function GasLevelNotice({ level }: { level?: GasLevel }) {
  const high = highGas(level);
  if (!high) return null;
  return (
    <div className="gas-level-notice" role="note">
      <Fuel size={16} aria-hidden="true" />
      <strong>{t("Gas is high")}</strong>
      <span className="gas-level-price">{high.gwei} gwei</span>
      <span className="gas-level-median">
        {t("{percent}% above the 30-day median of {median} gwei", {
          percent: high.percent,
          median: high.median,
        })}
      </span>
    </div>
  );
}
