import type { ReactNode } from "react";
import { usePageDock } from "../dock";
import { useCardHighlight } from "../use-card-highlight";
import { t } from "../../../shared/i18n/core";
import "./swap-ticket.css";

export function SwapTicket({
  mode,
  controls,
  children,
  market,
  orders,
}: {
  mode?: ReactNode;
  controls?: ReactNode;
  children: ReactNode;
  /** Pops out beside the ticket: price and order book. */
  market?: ReactNode;
  /** Shown under the book and the ticket while the market panel is open. */
  orders?: ReactNode;
}) {
  const highlight = useCardHighlight<HTMLDivElement>(true);
  // Reviews and proof progress open right beside the ticket.
  const setDock = usePageDock();
  return (
    <section
      className={`swap-page${market ? " swap-page-with-market" : ""}`}
      aria-label={t("Swap assets")}
    >
      {market}
      <div ref={highlight} className="swap-page-ticket">
        <div className="swap-ticket-header">
          {mode ?? <strong className="swap-ticket-tab">{t("Swap")}</strong>}
          {/* The quote clock sits right beside the settings, both at the header's end. */}
          {controls && <div className="swap-ticket-controls">{controls}</div>}
        </div>
        {children}
      </div>
      <aside
        ref={setDock}
        className="side-dock swap-page-dock"
        aria-label={t("Details")}
      />
      {market && orders && <div className="swap-page-orders">{orders}</div>}
    </section>
  );
}
