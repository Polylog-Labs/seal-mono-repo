import { popupType } from "../../../shared/apple-webkit";
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { Check, ChevronDown, Clock3 } from "lucide-react";
import { plural, t } from "../../../shared/i18n/core";

const expiryUnits = { Minutes: 1, Hours: 60, Days: 1440 } as const;
type ExpiryUnit = keyof typeof expiryUnits;
const expiryOptions = Object.keys(expiryUnits) as ExpiryUnit[];
const unitLabel = (unit: ExpiryUnit) =>
  ({ Minutes: t("Minutes"), Hours: t("Hours"), Days: t("Days") })[unit];

function ExpiryUnitSelect({
  value,
  onChange,
  disabled,
}: {
  value: ExpiryUnit;
  onChange: (unit: ExpiryUnit) => void;
  disabled: boolean;
}) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    if (disabled) {
      setOpen(false);
      return;
    }
    root.current
      ?.querySelector<HTMLButtonElement>('[aria-selected="true"]')
      ?.focus({ preventScroll: true });
    function dismissOutside(event: PointerEvent) {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener("pointerdown", dismissOutside);
    return () => document.removeEventListener("pointerdown", dismissOutside);
  }, [open, disabled]);

  function close() {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape" && open) {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    if (!open) {
      setOpen(true);
      return;
    }
    const options = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>(
        '[role="option"]',
      ),
    );
    const index = options.findIndex(
      (option) => option === document.activeElement,
    );
    const next =
      event.key === "ArrowDown"
        ? index + 1
        : event.key === "ArrowUp"
          ? index - 1
          : event.key === "Home"
            ? 0
            : options.length - 1;
    options[(next + options.length) % options.length]?.focus();
  }

  return (
    <div
      className="limit-order-unit"
      ref={root}
      onKeyDown={navigate}
      onBlur={(event) => {
        if (
          event.relatedTarget &&
          !event.currentTarget.contains(event.relatedTarget)
        )
          setOpen(false);
      }}
    >
      <button
        className="limit-order-unit-trigger"
        type="button"
        ref={trigger}
        aria-label={t("Expiry unit, {value}", { value: unitLabel(value) })}
        aria-haspopup={popupType("listbox")}
        aria-expanded={open && !disabled}
        aria-controls={open && !disabled ? id : undefined}
        disabled={disabled}
        onClick={() => setOpen(!open)}
      >
        {unitLabel(value)}
        <ChevronDown size={12} aria-hidden="true" />
      </button>
      {open && !disabled && (
        <div
          className="limit-order-unit-menu"
          id={id}
          role="listbox"
          aria-label={t("Expiry unit")}
        >
          {expiryOptions.map((unit) => (
            <button
              type="button"
              key={unit}
              className="limit-order-unit-option"
              role="option"
              tabIndex={-1}
              aria-selected={value === unit}
              onClick={() => {
                onChange(unit);
                close();
              }}
            >
              {unitLabel(unit)}
              {value === unit && <Check size={14} aria-hidden="true" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export type OrderExpiry = { amount: string; unit: ExpiryUnit };

export function expiryInMinutes(expiry: OrderExpiry) {
  return Number(expiry.amount) * expiryUnits[expiry.unit];
}

export function orderExpiryFromMinutes(value: string): OrderExpiry {
  const minutes = Number(value);
  for (const unit of ["Days", "Hours"] as const) {
    if (minutes > 0 && minutes % expiryUnits[unit] === 0)
      return { amount: String(minutes / expiryUnits[unit]), unit };
  }
  return { amount: value, unit: "Minutes" };
}

export function formatOrderExpiry(value: string) {
  const expiry = orderExpiryFromMinutes(value);
  const count = Number(expiry.amount);
  const amount = count.toLocaleString("en-US", { maximumFractionDigits: 8 });
  if (expiry.unit === "Days")
    return plural(count, "{amount} day", "{amount} days", { amount });
  if (expiry.unit === "Hours")
    return plural(count, "{amount} hour", "{amount} hours", { amount });
  return plural(count, "{amount} minute", "{amount} minutes", { amount });
}

export function OrderExpiryField({
  value,
  onChange,
  disabled,
  step = 1,
}: {
  value: OrderExpiry;
  onChange: (next: OrderExpiry) => void;
  disabled: boolean;
  step?: number | "any";
}) {
  const id = useId();
  return (
    <div className="limit-order-expiry">
      <Clock3 size={15} aria-hidden="true" />
      <label htmlFor={id}>{t("Expires in")}</label>
      <div className="limit-order-duration">
        <input
          id={id}
          type="text"
          inputMode={step === "any" ? "decimal" : "numeric"}
          autoComplete="off"
          spellCheck={false}
          value={value.amount}
          onChange={(event) =>
            onChange({
              ...value,
              // Text, not a native number field: no platform spinners or tint.
              amount:
                step === "any"
                  ? event.target.value.replace(/[^\d.]/g, "")
                  : event.target.value.replace(/\D/g, ""),
            })
          }
          disabled={disabled}
        />
        <ExpiryUnitSelect
          value={value.unit}
          onChange={(unit) => onChange({ ...value, unit })}
          disabled={disabled}
        />
      </div>
    </div>
  );
}
