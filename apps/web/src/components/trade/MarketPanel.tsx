import { OrderBook } from "./OrderBook";
import { inputNumber, type Book } from "./order-book";
import { t } from "../../../../shared/i18n/core";
import "./trade.css";

export interface LimitMarket {
  base: string;
  quote: string;
  price?: number;
  readBook: () => { book: Book; note?: string };
  onPrice?: (price: number) => void;
}

/** Only compute depth while the book is visible. */
export function MarketPanel({
  id,
  base,
  quote,
  price,
  readBook,
  onPrice,
}: LimitMarket & { id: string }) {
  const { book, note } = readBook();
  return (
    <aside id={id} className="market-panel" aria-label={t("Order book")}>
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
