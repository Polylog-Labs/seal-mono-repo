import type { PoolPosition } from "../types";
import { IssuerFreezeNote } from "./IssuerFreezeNote";
import { t } from "../../../shared/i18n/core";
import "./position-workspace.css";

export function PositionModePicker({
  label,
  selected,
  positions,
  onChange,
  disabled,
}: {
  label: string;
  selected: PoolPosition;
  positions: PoolPosition[];
  onChange: (position: PoolPosition) => void;
  disabled?: boolean;
}) {
  return (
    <fieldset className="position-mode-picker" disabled={disabled}>
      <legend>
        {label}
        {/* Supplying USDC or USDT to Aave: the issuer can still freeze it. */}
        {positions.some(
          (p) => p.symbol === selected.symbol && p.mode === "aave",
        ) && <IssuerFreezeNote symbol={selected.symbol} />}
      </legend>
      <div className="segmented-control">
        {positions
          .filter((p) => p.symbol === selected.symbol)
          .map((p) => (
            <button
              key={p.id}
              type="button"
              aria-pressed={selected.id === p.id}
              onClick={() => onChange(p)}
            >
              {p.mode === "idle" ? t("Idle") : "Aave"}
            </button>
          ))}
      </div>
    </fieldset>
  );
}
