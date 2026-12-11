import { en } from "../../shared/i18n/core";
import { formatUnits } from "ethers";
import type { IntentTerms } from "@seal-pool/sdk/stark";
import type { OwnLeg } from "./activity-detail";
import type { DetailFormat } from "./activity-detail";
import { textTokens, tradeSwap, type SwapSide } from "./activity-swaps";
import { formatBookNumber } from "./components/trade/order-book";
import type { BalanceNote, OrderRow } from "./components/trade/OrdersPanel";
import type { Activity } from "./types";

/**
 * The account's orders and private-quote trades, as the Orders panel lists them (Open orders and
 * Order history), from what the account file holds: each order's record with its end once known
 * (`closed`, saved by `wallet.intents()`), and each trade's record and leg. Nothing here asks the
 * chain or the relayer, so the panel shows them as soon as the account opens; each read of where
 * the orders stand (`wallet.intents()`, after a sync) then updates them in place, by id.
 */

export type OrderStatus =
  | "prepared"
  | "open"
  | "filled"
  | "cancelled"
  | "expired"
  | "withdrawn";
/** One of this account's orders and where it stands. */
interface OrderFill {
  sellAmount?: bigint;
  credit: bigint;
}
export interface ListedOrder {
  id: string;
  notes: bigint[];
  published?: boolean;
  closed?: {status: "filled" | "cancelled" | "expired"; fill?: OrderFill};
  terms: Pick<
    IntentTerms,
    | "sellPosition"
    | "sellShares"
    | "buyPosition"
    | "startAmount"
    | "endAmount"
    | "auctionStart"
    | "auctionEnd"
    | "expiresAt"
  > & { recoveryHash?: string };
  status: OrderStatus;
  /** While open: what a fill would credit now. */
  credit?: bigint;
  fill?: OrderFill;
  /** From the account file alone: where it stands isn't read yet. */
  unread?: boolean;
}

const ENDED = new Set<OrderStatus>(["filled", "cancelled", "expired"]);
const lower = (value: string) => value.toLowerCase();

/**
 * The orders as the account file holds them, before anything is read: an ended one as it was
 * saved; one never published (no proof) as that; any other as open until a read says otherwise.
 */
export function savedOrders(
  records:
    | readonly (Pick<
        ListedOrder,
        "id" | "notes" | "terms" | "published" | "closed"
      > & { intent?: unknown })[]
    | undefined,
): ListedOrder[] {
  return (records ?? []).map((record): ListedOrder => {
    if (record.closed)
      return {
        ...record,
        status: record.closed.status,
        fill:
          record.closed.status === "filled" ? record.closed.fill : undefined,
      };
    return record.intent
      ? { ...record, status: "open", unread: true }
      : { ...record, status: "prepared" };
  });
}

/**
 * The saved orders with this session's reads: a read order replaces its saved row, except that an
 * end saved since (a later read, or another device's) stands over a read that hadn't seen it. One
 * row per order, in the account file's order.
 */
export function mergeOrders(
  saved: readonly ListedOrder[],
  read: readonly ListedOrder[],
): ListedOrder[] {
  const byId = new Map(read.map((row) => [lower(row.id), row]));
  const rows = saved.map((row) => {
    const fresh = byId.get(lower(row.id));
    byId.delete(lower(row.id));
    return fresh && !(row.closed && !ENDED.has(fresh.status)) ? fresh : row;
  });
  return [...rows, ...byId.values()];
}

/** A position as the panel names it. */
export interface OrderPosition {
  id: string;
  symbol: string;
  decimals: number;
  mode: "idle" | "aave";
}
export interface OrderFormat {
  position(id: string): OrderPosition | undefined;
  /** Shares of a position in its token's units, when a rate for it is known here. */
  shareUnits(position: string, shares: bigint): bigint | undefined;
  now: number;
}

/**
 * Which balance a side came from or went to, in the words the swap ticket uses ("Idle", "Aave",
 * "Earns yield on Aave"), never "shares". Only the earning (Aave) balance is named; a side with no
 * note is the idle balance.
 */
export const FROM_AAVE: BalanceNote = {
  label: en("from Aave"),
  title: en("Sold from your Aave earning balance"),
};
export const TO_AAVE: BalanceNote = {
  label: en("to Aave"),
  title: en("Received into your Aave earning balance, where it earns yield"),
};
const fromBalance = (p: OrderPosition | undefined) =>
  p?.mode === "aave" ? FROM_AAVE : undefined;
const toBalance = (p: OrderPosition | undefined) =>
  p?.mode === "aave" ? TO_AAVE : undefined;

export type OrderTone = NonNullable<OrderRow["tone"]>;
/** A row of the panel, without its buttons: the app adds Cancel or Discard by `order`. */
export interface OrderHistoryRow extends Omit<OrderRow, "actions" | "tone"> {
  /** Listed under Open orders (else in Order history). */
  open: boolean;
  tone: OrderTone;
  /** The order behind an order's row; absent from a trade's. */
  order?: ListedOrder;
}

export const ORDER_STATUS_LABELS: Record<OrderStatus, string> = {
  prepared: en("Not published · no proof"),
  open: en("Open"),
  filled: en("Filled"),
  cancelled: en("Cancelled onchain"),
  expired: en("Expired"),
  withdrawn: en("Funds moved · no longer fillable"),
};
const ORDER_TONES: Record<OrderStatus, OrderTone> = {
  prepared: "warn",
  open: "open",
  filled: "done",
  cancelled: "muted",
  expired: "muted",
  withdrawn: "warn",
};
/** Past its expiry but not read yet: it may have filled first, so it says neither. */
export const UNREAD_ENDED = en("Syncing");

/** An open order past its expiry reads as expired at once, before the next sync. */
export const orderState = (row: ListedOrder, now: number): OrderStatus =>
  (row.status === "open" || row.status === "prepared") &&
  Number(row.terms.expiresAt) * 1000 <= now
    ? "expired"
    : row.status;

/** Two decimals: an order sells whole shares, so its token value carries many. */
const hundredths = (units: bigint, decimals: number) =>
  Number(formatUnits(units, decimals)).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
const amount = (units: bigint, p: OrderPosition) =>
  `${formatBookNumber(Number(formatUnits(units, p.decimals)))} ${p.symbol}`;

/**
 * An order's row. What it sells, in its token: what its fill paid, or its shares at a rate known
 * here, or else the amount its swap record (`record`, a market swap's) saved as confirmed. Never a
 * count of the vault's shares, which people don't know: with none of those it reads "—".
 */
export function orderRow(
  row: ListedOrder,
  format: OrderFormat,
  record?: Activity,
): OrderHistoryRow | undefined {
  const { terms } = row;
  const sell = format.position(terms.sellPosition),
    buy = format.position(terms.buyPosition);
  if (!sell || !buy) return undefined;
  const sold =
    row.fill?.sellAmount ?? format.shareUnits(sell.id, terms.sellShares);
  const confirmed = record?.detail?.trim();
  /** What it sells, as a number of tokens. */
  const selling =
    sold !== undefined
      ? Number(formatUnits(sold, sell.decimals))
      : textTokens(confirmed, sell.symbol);
  // What a fill credited, as the Activity page shows it; else what a fill would credit now.
  const receive = row.fill?.credit ?? row.credit ?? terms.endAmount;
  const state = orderState(row, format.now);
  const open = state === "open" || state === "prepared";
  return {
    id: row.id,
    open,
    // Proving starts the auction clock, so this is when the order was placed.
    time: Number(terms.auctionStart) * 1000,
    type:
      terms.startAmount === terms.endAmount
        ? en("Limit")
        : en("Market", "order"),
    sell:
      sold !== undefined
        ? `${hundredths(sold, sell.decimals)} ${sell.symbol}`
        : (confirmed ?? "—"),
    sellNote: fromBalance(sell),
    sellTitle:
      sold === undefined && !confirmed
        ? en`Its amount in ${sell.symbol} isn’t known on this device yet.`
        : undefined,
    receive: amount(receive, buy),
    receiveNote: toBalance(buy),
    // The floor per token sold: the limit an order never fills below.
    price: selling
      ? `${formatBookNumber(Number(formatUnits(terms.endAmount, buy.decimals)) / selling)} ${buy.symbol}`
      : undefined,
    expires: Number(terms.expiresAt) * 1000,
    // Past its expiry and not read yet, it may have filled before it: neither is said until read.
    status:
      row.unread && state === "expired"
        ? UNREAD_ENDED
        : ORDER_STATUS_LABELS[state],
    tone: row.unread && state === "expired" ? "muted" : ORDER_TONES[state],
    order: row,
  };
}

/** A private-quote trade: one of this account's swap records with `swapRoute: "rfq"`. */
export const isTrade = (record: Activity) =>
  record.kind === "swap" && record.swapRoute === "rfq";

/**
 * A private-quote trade's row, from what the account recorded: the leg its record names (`trade`)
 * and the record saved when it settled, paired as the Activity page pairs them (`tradeSwap`). A
 * record is saved only once its trade settled, so each is filled. A side no record holds reads "—".
 */
export function tradeRow(
  record: Activity,
  legs: readonly OwnLeg[],
  format: OrderFormat,
): OrderHistoryRow {
  const trade = record.trade && lower(record.trade);
  const leg = trade
    ? legs.find((item) => item.tradeHash && lower(item.tradeHash) === trade)
    : undefined;
  const swap = tradeSwap({ format: detailFormat(format) }, record, leg);
  const text = (side: SwapSide) => side.text ?? "—";
  const sold = leg?.sold ? format.position(leg.sold.position) : undefined;
  const bought = leg ? format.position(leg.receives.position) : undefined;
  const price =
    swap.sold.value && swap.bought.value !== undefined && swap.bought.symbol
      ? `${formatBookNumber(swap.bought.value / swap.sold.value)} ${swap.bought.symbol}`
      : undefined;
  return {
    id: record.id,
    open: false,
    time: record.timestamp,
    type: en("Private quote"),
    sell: text(swap.sold),
    sellNote: fromBalance(sold),
    sellTitle: swap.sold.text
      ? undefined
      : en("This trade was saved before trades kept what they sold."),
    receive: text(swap.bought),
    receiveNote: toBalance(bought),
    price,
    status: en("Filled"),
    tone: "done",
  };
}

/** What `tradeSwap` reads of a format, from the panel's. */
function detailFormat(format: OrderFormat): DetailFormat {
  const units = (id: string, value: bigint) => {
    const p = format.position(id);
    return p && amount(value, p);
  };
  return {
    shares: (id, shares) => {
      const value = format.shareUnits(id, shares);
      return value === undefined ? undefined : units(id, value);
    },
    assets: units,
    token: (id) => format.position(id),
    shareUnits: format.shareUnits,
    position: (id) => format.position(id)?.symbol,
    mode: (id) => format.position(id)?.mode,
    date: (ms) => new Date(ms).toISOString(),
    now: format.now,
  };
}

/**
 * Every row of the panel: the orders, and the private-quote trades the account recorded. Order
 * history lists the rows that aren't open.
 */
export function orderHistoryRows(
  orders: readonly ListedOrder[],
  activity: readonly Activity[],
  legs: readonly OwnLeg[],
  format: OrderFormat,
): OrderHistoryRow[] {
  // A market swap's record names its order: what it saved as sold stands in for a rate.
  const records = new Map(
    activity.flatMap((record) =>
      record.kind === "swap" && record.intent
        ? [[lower(record.intent), record] as const]
        : [],
    ),
  );
  return [
    ...orders.flatMap(
      (row) => orderRow(row, format, records.get(lower(row.id))) ?? [],
    ),
    ...activity.filter(isTrade).map((record) => tradeRow(record, legs, format)),
  ];
}
