import { plural, t } from "../../../../shared/i18n/core";

export function MarketToggle({
  panelId,
  expanded,
  toggle,
  orders,
}: {
  panelId: string;
  expanded: boolean;
  toggle: () => void;
  orders: number;
}) {
  return (
    <button
      type="button"
      className="swap-settings-toggle swap-market-toggle"
      aria-label={
        orders
          ? plural(
              orders,
              "Order book and orders, # open",
              "Order book and orders, # open",
            )
          : t("Order book and orders")
      }
      title={expanded ? t("Collapse order book") : t("Expand order book")}
      aria-expanded={expanded}
      aria-controls={expanded ? panelId : undefined}
      onClick={toggle}
    >
      <svg
        width="20"
        height="20"
        viewBox="0 0 24 24"
        aria-hidden="true"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path
          d={expanded ? "M5 5v14 M11 6l6 6-6 6" : "M19 5v14 M13 6l-6 6 6 6"}
        />
      </svg>
      {orders > 0 && (
        <span className="swap-market-count" aria-hidden="true">
          {orders}
        </span>
      )}
    </button>
  );
}
