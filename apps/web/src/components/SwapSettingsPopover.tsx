import { useEffect, useRef, type RefObject } from "react";
import { CloseLabel } from "./CloseLabel";
import { SlippageSettings } from "./SwapSlippage";
import { EarnYieldToggle } from "./EarnYieldToggle";
import { t } from "../../../shared/i18n/core";

export function SwapSettingsPopover({
  anchor,
  value,
  onChange,
  disabled,
  close,
  slippage = true,
  earn,
}: {
  anchor: RefObject<HTMLButtonElement | null>;
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  close: () => void;
  /** Limit orders have no slippage. */
  slippage?: boolean;
  earn?: { value: boolean; onChange: (earn: boolean) => void };
}) {
  const panel = useRef<HTMLDivElement>(null);
  const latestClose = useRef(close);
  latestClose.current = close;
  useEffect(() => {
    panel.current?.focus({ preventScroll: true });
    const outside = (event: PointerEvent) => {
      if (
        !panel.current?.contains(event.target as Node) &&
        !anchor.current?.contains(event.target as Node)
      )
        latestClose.current();
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [anchor]);
  function dismiss() {
    close();
    anchor.current?.focus({ preventScroll: true });
  }
  return (
    <div
      ref={panel}
      className="swap-settings-popover"
      role="dialog"
      aria-label={t("Swap settings")}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          dismiss();
        }
      }}
      onBlur={(event) => {
        if (
          event.relatedTarget &&
          !event.currentTarget.contains(event.relatedTarget) &&
          !anchor.current?.contains(event.relatedTarget)
        )
          close();
      }}
    >
      <div className="swap-settings-heading">
        <h3>{t("Swap settings")}</h3>
        <button
          type="button"
          className="icon-button"
          aria-label={t("Close swap settings")}
          onClick={dismiss}
        >
          <CloseLabel size={16} />
        </button>
      </div>
      {slippage && (
        <SlippageSettings
          value={value}
          onChange={onChange}
          disabled={disabled}
        />
      )}
      {earn && (
        <EarnYieldToggle
          value={earn.value}
          onChange={earn.onChange}
          disabled={disabled}
        />
      )}
    </div>
  );
}
