import { useId } from "react";
import { Sprout } from "lucide-react";
import { t } from "../../../shared/i18n/core";
import "./trade/trade.css";

/** The swap setting that keeps received assets earning yield. */
export function EarnYieldToggle({
  value,
  onChange,
  disabled,
}: {
  value: boolean;
  onChange: (earn: boolean) => void;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <div className="earn-yield-setting">
      <label htmlFor={id}>
        <Sprout size={16} aria-hidden="true" />
        <span>
          <strong>{t("Earn yield on received assets")}</strong>
          <small>
            {value
              ? t("What you receive is supplied to Aave and starts earning.")
              : t(
                  "What you receive is held without yield. Uses slightly less gas.",
                )}
          </small>
        </span>
      </label>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={value}
        className="switch"
        disabled={disabled}
        onClick={() => onChange(!value)}
      >
        <span aria-hidden="true" />
      </button>
    </div>
  );
}
