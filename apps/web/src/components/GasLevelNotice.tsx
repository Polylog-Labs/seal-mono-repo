import { Fuel } from "lucide-react";
import { highGas, type GasLevel } from "../gas-level";
import { t } from "../../../shared/i18n/core";
import "./gas-level-notice.css";

/** Shared by the Gas page and transaction reviews. No warning without a reliable median. */
export function GasLevelNotice({ level }: { level?: GasLevel }) {
  const high = highGas(level);
  if (!high) return null;
  const { multiple, median } = high;
  return (
    <div className="gas-level-notice" role="note">
      <Fuel size={16} aria-hidden="true" />
      <strong>
        {level?.source === "ethereum-mainnet"
          ? t("Ethereum gas is high")
          : t("Gas is high")}
      </strong>
      <span className="gas-level-price">{high.gwei} gwei</span>
      <span className="gas-level-median">
        {high.fullWindow
          ? t("{multiple}× the 30-day median of {median} gwei", {
              multiple,
              median,
            })
          : t("{multiple}× the recent median of {median} gwei", {
              multiple,
              median,
            })}
      </span>
    </div>
  );
}
