import type { ReactNode } from "react";
import { OrderBook } from "./OrderBook";
import { inputNumber, type Book } from "./order-book";
import { plural, t } from "../../../../shared/i18n/core";
import "./trade.css";

/**
 * Pops out beside the swap card: the pair's order book with depth. It takes
 * the card's height and shows as many levels as fit. Closed until the chart
 * button is pressed.
 */
export function MarketPanel({
  base,
  quote,
  price,
  book,
  note,
  onPrice,
}: {
  base: string;
  quote: string;
  price?: number;
  book: Book;
  note?: string;
  onPrice?: (price: number) => void;
}) {
  return (
    <aside className="market-panel" aria-label={t("Order book")}>
      <div className="market-card">
        <header className="market-panel-head">
          <div>
            <span>
              {base}/{quote}
            </span>
            <strong>
              {price ? inputNumber(price) : "—"} <small>{quote}</small>
            </strong>
          </div>
          <span className="market-panel-tag">{t("Order book")}</span>
        </header>
        <OrderBook
          book={book}
          base={base}
          quote={quote}
          fit
          note={note}
          onPrice={onPrice}
        />
      </div>
    </aside>
  );
}

/** The chart button in the ticket header, with a count of open orders. */
export function MarketToggle({
  open,
  toggle,
  orders = 0,
  icon,
}: {
  open: boolean;
  toggle: () => void;
  orders?: number;
  icon: ReactNode;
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
      aria-pressed={open}
      onClick={toggle}
    >
      {icon}
      {orders > 0 && (
        <span className="swap-market-count" aria-hidden="true">
          {orders}
        </span>
      )}
    </button>
  );
}
