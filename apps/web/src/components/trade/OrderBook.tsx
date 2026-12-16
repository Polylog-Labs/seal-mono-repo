import { useLayoutEffect, useRef, useState } from "react";
import { formatBookNumber, ladder, type Book } from "./order-book";
import { say, t } from "../../../../shared/i18n/core";
import "./trade.css";

const ROW_HEIGHT = 24;

/** Price ladder with cumulative depth bars. Clicking a level sets the limit price. */
export function OrderBook({
  book,
  base,
  quote,
  depth = 9,
  fit = false,
  onPrice,
  note,
}: {
  book: Book;
  base: string;
  quote: string;
  depth?: number;
  /** Fill the container's height and show as many levels per side as fit. */
  fit?: boolean;
  onPrice?: (price: number) => void;
  note?: string;
}) {
  const hasLevels = book.bids.length + book.asks.length > 0;
  const side = useRef<HTMLDivElement>(null);
  const [fitted, setFitted] = useState<number>();
  useLayoutEffect(() => {
    const element = side.current;
    if (!fit || !element) return;
    const measure = () =>
      // The side has 4px of padding above and below its rows.
      setFitted(
        Math.max(1, Math.floor((element.clientHeight - 8) / ROW_HEIGHT)),
      );
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [fit, hasLevels]);
  const { bids, asks, spread } = ladder(book, fit ? (fitted ?? 1) : depth);
  const empty = !bids.length && !asks.length;
  const rowLabel = (level: (typeof bids)[number], side: "bid" | "ask") => {
    const values = {
      price: formatBookNumber(level.price),
      quote,
      size: formatBookNumber(level.size),
      base,
    };
    if (side === "bid")
      return level.mine
        ? t(
            "Bid {price} {quote}, size {size} {base}, includes your order",
            values,
          )
        : t("Bid {price} {quote}, size {size} {base}", values);
    return level.mine
      ? t(
          "Ask {price} {quote}, size {size} {base}, includes your order",
          values,
        )
      : t("Ask {price} {quote}, size {size} {base}", values);
  };
  const row = (level: (typeof bids)[number], side: "bid" | "ask") => (
    <button
      type="button"
      key={`${side}-${level.price}`}
      className={`book-row book-${side}`}
      disabled={!onPrice}
      onClick={() => onPrice?.(level.price)}
      aria-label={rowLabel(level, side)}
    >
      <span
        className="book-depth"
        style={{ transform: `scaleX(${level.share})` }}
        aria-hidden="true"
      />
      <span className="book-price">
        {level.mine && <i className="book-mine" aria-hidden="true" />}
        {formatBookNumber(level.price)}
      </span>
      <span>{formatBookNumber(level.size, 4)}</span>
      <span>{formatBookNumber(level.total, 4)}</span>
    </button>
  );
  return (
    <section
      className={`order-book${fit ? " order-book-fit" : ""}`}
      aria-label={t("{pair} order book", { pair: `${base}/${quote}` })}
    >
      <div className="book-head" aria-hidden="true">
        <span>{t("Price ({asset})", { asset: quote })}</span>
        <span>{t("Size ({asset})", { asset: base })}</span>
        <span>{t("Total ({asset})", { asset: base })}</span>
      </div>
      {empty ? (
        <p className="book-empty">
          {t("No open limit orders for this pair yet.")}
        </p>
      ) : (
        <>
          <div className="book-side book-asks" ref={side}>
            {[...asks].reverse().map((level) => row(level, "ask"))}
          </div>
          <div className="book-spread" role="status">
            <span>{t("Spread")}</span>
            <strong>{spread ? formatBookNumber(spread.abs) : "—"}</strong>
            <span>{spread ? `${spread.pct.toFixed(3)}%` : ""}</span>
          </div>
          <div className="book-side book-bids">
            {bids.map((level) => row(level, "bid"))}
          </div>
        </>
      )}
      {note && <p className="book-note">{say(note)}</p>}
    </section>
  );
}
