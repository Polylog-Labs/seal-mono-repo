/** One aggregated price level. `size` is in the base asset. */
export interface BookLevel {
  price: number;
  size: number;
  mine?: boolean;
}
/** Bids from the best (highest) price down; asks from the best (lowest) up. */
export interface Book {
  bids: BookLevel[];
  asks: BookLevel[];
}
/** A resting order that sells `sell` of one asset for at least `receive` of another. */
export interface BookOrder {
  source: string;
  destination: string;
  sell: number;
  receive: number;
  mine?: boolean;
}

export function formatBookNumber(value: number, digits = 6) {
  if (!Number.isFinite(value)) return "—";
  if (value === 0) return "0";
  const abs = Math.abs(value);
  const fraction =
    abs >= 1000
      ? 2
      : abs >= 1
        ? 4
        : Math.min(8, digits + 2 - Math.ceil(Math.log10(abs)));
  return value.toLocaleString("en-US", {
    maximumFractionDigits: Math.max(0, fraction),
  });
}

/** Trims a computed number for an amount input without scientific notation. */
export function inputNumber(value: number, decimals = 8) {
  if (!Number.isFinite(value) || value <= 0) return "";
  const places = Math.max(
    0,
    Math.min(decimals, value >= 1000 ? 2 : value >= 1 ? 6 : 8),
  );
  return value.toFixed(places).replace(/\.?0+$/, "");
}

/**
 * A "Max" button's amount: as `inputNumber` shows it, but rounded down, so a balance of
 * 1,098.387899 fills 1,098.38 and never more than there is.
 */
export function maxInputNumber(value: number, decimals = 8) {
  if (!Number.isFinite(value) || value <= 0) return "";
  const places = Math.max(
    0,
    Math.min(decimals, value >= 1000 ? 2 : value >= 1 ? 6 : 8),
  );
  // Extra digits first, then cut: rounding happens only far below the places kept.
  const [whole, fraction = ""] = value
    .toFixed(Math.min(places + 6, 20))
    .split(".");
  const kept = fraction.slice(0, places).replace(/0+$/, "");
  return kept ? `${whole}.${kept}` : whole;
}

function merge(levels: BookLevel[], descending: boolean) {
  const byPrice = new Map<string, BookLevel>();
  for (const level of levels) {
    if (!(level.price > 0) || !(level.size > 0)) continue;
    const key = level.price.toPrecision(7);
    const previous = byPrice.get(key);
    byPrice.set(key, {
      price: Number(key),
      size: (previous?.size ?? 0) + level.size,
      mine: previous?.mine || level.mine,
    });
  }
  return [...byPrice.values()].sort((a, b) =>
    descending ? b.price - a.price : a.price - b.price,
  );
}

/**
 * Builds the book for `base`/`quote` from full-fill orders. An order selling
 * the base is an ask; an order selling the quote is a bid for the base.
 */
export function bookFromOrders(
  orders: readonly BookOrder[],
  base: string,
  quote: string,
  seed: Book = { bids: [], asks: [] },
): Book {
  const bids = [...seed.bids],
    asks = [...seed.asks];
  for (const order of orders) {
    if (!(order.sell > 0) || !(order.receive > 0)) continue;
    if (order.source === base && order.destination === quote)
      asks.push({
        price: order.receive / order.sell,
        size: order.sell,
        mine: order.mine,
      });
    else if (order.source === quote && order.destination === base)
      bids.push({
        price: order.sell / order.receive,
        size: order.receive,
        mine: order.mine,
      });
  }
  return { bids: merge(bids, true), asks: merge(asks, false) };
}

/** Deterministic example liquidity around a mid price, for the sandbox only. */
export function exampleBook(
  base: string,
  quote: string,
  mid: number,
  stable: boolean,
  levels = 14,
): Book {
  if (!(mid > 0)) return { bids: [], asks: [] };
  let state = 2166136261;
  for (const char of `${base}/${quote}`)
    state = Math.imul(state ^ char.charCodeAt(0), 16777619);
  const random = () => {
    state = Math.imul(state ^ (state >>> 15), 2246822507);
    state = Math.imul(state ^ (state >>> 13), 3266489909);
    return ((state ^= state >>> 16) >>> 0) / 4294967296;
  };
  const step = stable ? 0.0001 : 0.0006;
  const unit = 25_000 / (stable ? mid : mid * 6);
  const side = (direction: 1 | -1) =>
    Array.from({ length: levels }, (_, index) => ({
      price: Number(
        (
          mid *
          (1 + direction * step * (index + 0.6 + random() * 0.5))
        ).toPrecision(7),
      ),
      size: unit * (0.35 + random() * 1.6) * (1 + index * 0.12),
    }));
  return { bids: side(-1), asks: side(1) };
}

/** Cumulative totals outward from the best price, sharing one scale. */
export function ladder(book: Book, depth = 9) {
  const run = (levels: BookLevel[]) => {
    let total = 0;
    return levels.slice(0, depth).map((level) => ({
      ...level,
      total: (total += level.size),
      share: 0,
    }));
  };
  const bids = run(book.bids),
    asks = run(book.asks);
  const max = Math.max(bids.at(-1)?.total ?? 0, asks.at(-1)?.total ?? 0);
  for (const row of [...bids, ...asks]) row.share = max ? row.total / max : 0;
  const bestBid = bids[0]?.price,
    bestAsk = asks[0]?.price;
  const spread =
    bestBid && bestAsk
      ? { abs: bestAsk - bestBid, pct: ((bestAsk - bestBid) / bestAsk) * 100 }
      : undefined;
  const mid =
    bestBid && bestAsk ? (bestBid + bestAsk) / 2 : (bestBid ?? bestAsk);
  return { bids, asks, spread, mid };
}
