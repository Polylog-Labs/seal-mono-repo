import { useId, useState } from "react";
import { OrderExpiryField, type OrderExpiry } from "../OrderExpiryField";
import { en, say, t } from "../../../../shared/i18n/core";

export type ExpiryOption = { label: string; value: OrderExpiry };

/** A limit order's common expiries. */
const ORDER_OPTIONS: ExpiryOption[] = [
  { label: en("30 min"), value: { amount: "30", unit: "Minutes" } },
  { label: en("1 hour"), value: { amount: "1", unit: "Hours" } },
  { label: en("1 day"), value: { amount: "1", unit: "Days" } },
];

const matches = (a: OrderExpiry, b: OrderExpiry) =>
  a.amount === b.amount && a.unit === b.unit;

/** Common expiries as chips, or any amount of minutes, hours or days. */
export function ExpiryChips({
  value,
  onChange,
  disabled,
  options = ORDER_OPTIONS,
  label = en("Expiry"),
}: {
  value: OrderExpiry;
  onChange: (next: OrderExpiry) => void;
  disabled?: boolean;
  options?: ExpiryOption[];
  label?: string;
}) {
  const labelId = useId();
  // A saved default that is not one of the chips opens as custom.
  const [custom, setCustom] = useState(
    () => !options.some((option) => matches(option.value, value)),
  );
  return (
    <div className="expiry-row">
      <span id={labelId}>{say(label)}</span>
      <div className="chip-row" role="group" aria-labelledby={labelId}>
        {options.map((option) => (
          <button
            type="button"
            key={option.label}
            className="chip"
            disabled={disabled}
            aria-pressed={!custom && matches(option.value, value)}
            onClick={() => {
              setCustom(false);
              onChange(option.value);
            }}
          >
            {say(option.label)}
          </button>
        ))}
        <button
          type="button"
          className="chip"
          disabled={disabled}
          aria-pressed={custom}
          aria-expanded={custom}
          onClick={() => setCustom(true)}
        >
          {t("Custom")}
        </button>
      </div>
      {custom && (
        <div className="expiry-custom">
          <OrderExpiryField
            value={value}
            onChange={onChange}
            disabled={Boolean(disabled)}
          />
        </div>
      )}
    </div>
  );
}
