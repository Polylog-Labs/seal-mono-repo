import { TriangleAlert } from "lucide-react";
import { highGas, type GasLevel } from "../gas-level";
import { t } from "../../../shared/i18n/core";
import "./gas-level-notice.css";

/**
 * One quiet line when Ethereum's next base fee is more than 20% above its 30-day median, as the
 * relayer reads both (`gas-level.ts`): on the review of a relayed action's fee and on the Gas
 * page.
 * Nothing within 20%, or without a median.
 */
export function GasLevelNotice({ level }: { level?: GasLevel }) {
  const high = highGas(level);
  if (!high) return null;
  return (
    <p className="gas-level-notice" role="note">
      <TriangleAlert size={14} aria-hidden="true" />
      <span>
        {t(
          "Gas is high: {percent}% above its 30-day median ({gwei} gwei vs {median} gwei).",
          {
            percent: high.percent,
            gwei: high.gwei,
            median: high.median,
          },
        )}
      </span>
    </p>
  );
}
