import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { MarketPanel, type LimitMarket } from "./trade/MarketPanel";
import { MarketToggle } from "./trade/MarketToggle";
import { usePageDock } from "../dock";
import { useCardHighlight } from "../use-card-highlight";
import { t } from "../../../shared/i18n/core";
import "./swap-ticket.css";

export function PrivateQuotesTab({
  active,
  disabled,
  onClick,
}: {
  active: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  const label = t("Private quotes");
  return (
    <button
      type="button"
      aria-pressed={active}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
    >
      <span className="quotes-label">{label}</span>
      <span className="quotes-abbreviation" aria-hidden="true">
        RFQ
      </span>
    </button>
  );
}

export function SwapTicket({
  mode,
  controls,
  children,
  market,
  orders,
  ordersCount = 0,
}: {
  mode?: ReactNode;
  controls?: ReactNode;
  children: ReactNode;
  /** Only limit orders use the resting liquidity in the book. */
  market?: LimitMarket;
  ordersCount?: number;
  /** Shown under the book and the ticket while the market panel is open. */
  orders?: ReactNode;
}) {
  const marketId = useId();
  const [expanded, setExpanded] = useState(true);
  // Keep the user's choice across tab and pair changes. Reveal a newly placed
  // order so it is immediately available to manage.
  const seenOrders = useRef(ordersCount);
  useEffect(() => {
    if (ordersCount > seenOrders.current) setExpanded(true);
    seenOrders.current = ordersCount;
  }, [ordersCount]);
  const open = market && expanded;
  const highlight = useCardHighlight<HTMLDivElement>(true);
  // Reviews and proof progress open right beside the ticket.
  const setDock = usePageDock();
  return (
    <section
      className={`swap-page${open ? " swap-page-with-market" : ""}`}
      aria-label={t("Swap assets")}
    >
      {open && <MarketPanel id={marketId} {...market} />}
      <div ref={highlight} className="swap-page-ticket">
        <div className="swap-ticket-header">
          {mode ?? <strong className="swap-ticket-tab">{t("Swap")}</strong>}
          {/* The quote clock sits right beside the settings, both at the header's end. */}
          {(controls || market) && (
            <div className="swap-ticket-controls">
              {controls}
              {market && (
                <MarketToggle
                  panelId={marketId}
                  expanded={expanded}
                  orders={ordersCount}
                  toggle={() => setExpanded((value) => !value)}
                />
              )}
            </div>
          )}
        </div>
        {children}
      </div>
      <aside
        ref={setDock}
        className="side-dock swap-page-dock"
        aria-label={t("Details")}
      />
      {open && orders && <div className="swap-page-orders">{orders}</div>}
    </section>
  );
}
