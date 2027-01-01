import { en } from "../../shared/i18n/core";
import { formatUnits } from "ethers";
import type {
  DetailFormat,
  DetailTone,
  OwnIntent,
  OwnIntentStatus,
  OwnLeg,
  PoolEventKeys,
} from "./activity-detail";
import { stableCentsText } from "./assets";
import type { AmountRounding } from "./token-amount";
import type { Activity } from "./types";

/**
 * What one of this account's swaps sold and bought, and where it stands, from its own records
 * only: a market swap or a limit order (an intent, and once it filled the adapter's fill event,
 * which `wallet.intents()` reads with every status) or a private-quote trade (its RFQ leg, and the
 * record saved when it settled). The Activity list's row and its detail both read this, so the
 * row can't say "Complete" while the detail says "Sent to solvers".
 *
 * The pairing is the account statement's: an intent's fill sold what the pool paid the intents
 * contract and bought the note the adapter credited under the order's own hint; a trade sold what
 * this account's leg paid the counterparty (`sold` on the leg record) and bought what the
 * counterparty's leg paid it (`receives`). Nothing is requested and no figure is guessed: a side
 * no record holds reads "—".
 */

export type SwapRoute = "market" | "limit" | "rfq";
/** A row's and its detail's title. */
export const SWAP_TITLES: Record<SwapRoute, string> = {
  market: en("Swap"),
  limit: en("Limit order"),
  rfq: en("Private quote"),
};
/** How it was traded, as the detail's Route row says it. */
export const SWAP_ROUTES: Record<SwapRoute, string> = {
  market: en("Market", "order"),
  limit: en("Limit"),
  rfq: en("Private quote"),
};

export interface SwapSide {
  /** Its token, for the logo. */
  symbol?: string;
  /** "3,000 DAI"; absent when no record holds the amount ("—"). */
  text?: string;
  /** The amount in tokens, for the rate. */
  value?: number;
}
/**
 * What the bought side is: what a fill credited, the order's floor while nothing was bought
 * ("min"), an order sent a moment ago and not read yet ("Awaiting fill"), or an amount no record
 * holds ("—").
 */
export type BoughtState = "received" | "minimum" | "awaiting" | "unknown";
export interface SwapStatus {
  label: string;
  tone: DetailTone;
  summary: string;
}
export interface Swap {
  route: SwapRoute;
  status: SwapStatus;
  sold: SwapSide;
  bought: SwapSide & { state: BoughtState };
  /** "1 DAI = 0.9996 USDC", once both sides are known. */
  rate?: string;
  /** The fill's or the trade's transaction, when known. */
  transaction?: string;
  /** When it filled, from its block, when the sync read it (ms). */
  filledAt?: number;
  /** When it was placed or saved (ms). */
  placedAt?: number;
  /** An order's expiry (ms). */
  expiresAt?: number;
  /** An order's floor, in its buy token: "Receive at least". */
  minimum?: string;
  /** A private-quote trade this account made as the maker. */
  maker?: boolean;
}
export interface SwapContext {
  format: DetailFormat;
  /** The pool event of the fill or trade, when the account's sync read it. */
  keys?: PoolEventKeys;
  /** The account has read where its orders stand since it opened (`wallet.intents()`). */
  ordersRead?: boolean;
}

/** A published market swap lives this long, so an order sent this recently may not be read yet. */
const MARKET_LIFETIME_MS = 6 * 60_000;
const lower = (value: string) => value.toLowerCase();
/** The amount as a number of tokens, for the rate. */
const tokens = (units: bigint | undefined, decimals: number | undefined) =>
  units === undefined || decimals === undefined
    ? undefined
    : Number(formatUnits(units, decimals));
/** "3,000 DAI" → 3000. Only plain token amounts: never "… shares" or "< 0.000001 DAI". */
export function textTokens(
  text: string | undefined,
  symbol: string | undefined,
) {
  const match = text && /^([\d,]+(?:\.\d+)?) (\S+)$/.exec(text.trim());
  return match && (!symbol || match[2] === symbol)
    ? Number(match[1].replace(/,/g, ""))
    : undefined;
}
/** The token a recorded amount ends with: "0.1512 WETH" → "WETH". */
const textSymbol = (text: string | undefined) =>
  text ? /\s(\S+)$/.exec(text.trim())?.[1] : undefined;

/** "1 DAI = 0.9996 USDC": what one sold token brought. */
export function swapRate(sold: SwapSide, bought: SwapSide) {
  if (
    !sold.symbol ||
    !bought.symbol ||
    !sold.value ||
    bought.value === undefined ||
    !Number.isFinite(sold.value) ||
    !Number.isFinite(bought.value)
  )
    return undefined;
  const rate = bought.value / sold.value;
  const text =
    rate >= 1
      ? rate.toLocaleString("en-US", {
          maximumFractionDigits: rate >= 1000 ? 2 : 4,
        })
      : String(Number(rate.toPrecision(4)));
  return `1 ${sold.symbol} = ${text} ${bought.symbol}`;
}

/** Where an intent stands: an open one past its expiry reads expired at once, before a sync. */
export const intentState = (intent: OwnIntent, now: number): OwnIntentStatus =>
  (intent.status === "open" || intent.status === "prepared") &&
  Number(intent.terms.expiresAt) * 1000 <= now
    ? "expired"
    : intent.status;

const ORDER_STATUS: Record<
  OwnIntentStatus,
  { label: string; tone: DetailTone; summary: string }
> = {
  prepared: {
    label: en("Not published"),
    tone: "ended",
    summary: en("Its proof was never made, so no solver saw it."),
  },
  open: {
    label: en("Open"),
    tone: "pending",
    summary: en("Waiting for a solver to fill it at your price or better."),
  },
  filled: {
    label: en("Filled"),
    tone: "done",
    summary: en("A solver filled it in one private transaction."),
  },
  cancelled: {
    label: en("Cancelled"),
    tone: "ended",
    summary: en(
      "Cancelled before a solver filled it. Nothing was sold: its funds are in your balance, free to spend again.",
    ),
  },
  expired: {
    label: en("Expired"),
    tone: "ended",
    summary: en(
      "It expired before a solver filled it. Nothing was sold: its funds are in your balance, free to spend again.",
    ),
  },
  withdrawn: {
    label: en("No longer fillable"),
    tone: "ended",
    summary: en("Another action spent its funds, so it can't fill."),
  },
};
const SENT: SwapStatus = {
  label: en("Sent to solvers"),
  tone: "pending",
  summary: en(
    "Sent to solvers, who fill it at your minimum or better within about a minute.",
  ),
};
const COMPLETE: SwapStatus = {
  label: en("Complete"),
  tone: "done",
  summary: en("Filled in one private transaction."),
};

/** What an intent's fill sold and bought: its adapter event, or else the fill's pool logs. */
export function intentFill(
  intent: OwnIntent,
  keys: PoolEventKeys | undefined,
  format: DetailFormat,
):
  | {
      credit: bigint;
      sellAmount?: bigint;
      transactionHash?: string;
      block?: number;
    }
  | undefined {
  if (intent.fill) return intent.fill;
  if (!intent.terms.recoveryHash) return undefined;
  const hint = lower(intent.terms.recoveryHash);
  if (!keys?.hints.includes(hint)) return undefined;
  // The adapter credits the bought asset under the order's own hint; the pool paid it the sale.
  const credited = keys.deposits.find((d) => d.hint === hint);
  if (!credited) return undefined;
  const paid = format.intents
    ? keys.withdrawals.find((w) => w.recipient === format.intents)
    : undefined;
  return {
    credit: credited.assets,
    sellAmount: paid?.assets,
    transactionHash: keys.tx,
  };
}

/** An amount of a position's token: its logo, its text and its value. */
function units(
  format: DetailFormat,
  position: string,
  amount: bigint,
  rounding: AmountRounding,
): SwapSide {
  const token = format.token?.(position);
  return {
    symbol: token?.symbol,
    text: format.assets(position, amount, rounding),
    value: tokens(amount, token?.decimals),
  };
}
/**
 * Shares of a position as its token, at this account's rate. Never a count of the vault's shares,
 * which people don't know: with no rate on this device the amount is left out ("—").
 */
function shares(
  format: DetailFormat,
  position: string,
  amount: bigint,
): SwapSide {
  const token = format.token?.(position);
  const value = format.shareUnits?.(position, amount);
  return {
    symbol: token?.symbol,
    text:
      format.shareUnits && value === undefined
        ? undefined
        : format.shares(position, amount, "nearest"),
    value: tokens(value, token?.decimals),
  };
}
/** What a swap's own record says it sold: the amount as confirmed. */
const recorded = (activity: Activity): SwapSide => ({
  symbol: activity.token,
  text: activity.detail,
  value: textTokens(activity.detail, activity.token),
});

/**
 * A market swap or limit order, from its intent. `record` is the swap's own record (a market swap
 * saves one, naming its order): it makes the order a market swap and keeps the amount as confirmed.
 */
export function intentSwap(
  intent: OwnIntent,
  { format, keys }: SwapContext,
  record?: Activity,
): Swap {
  const { terms } = intent;
  const route: SwapRoute =
    record || terms.startAmount !== terms.endAmount ? "market" : "limit";
  const state = intentState(intent, format.now);
  const fill =
    state === "filled" ? intentFill(intent, keys, format) : undefined;
  const sold =
    fill?.sellAmount !== undefined
      ? units(format, terms.sellPosition, fill.sellAmount, "nearest")
      : record?.detail
        ? recorded(record)
        : shares(format, terms.sellPosition, terms.sellShares);
  // A floor: never shown above it.
  const floor = units(format, terms.buyPosition, terms.endAmount, "down");
  const bought: Swap["bought"] = fill
    ? {
        ...units(format, terms.buyPosition, fill.credit, "nearest"),
        state: "received",
      }
    : state === "filled"
      ? { symbol: floor.symbol, state: "unknown" }
      : { ...floor, state: "minimum" };
  // Spent inputs can also belong to a later action. A fill needs a matching credit.
  return {
    route,
    status:
      state === "open" && route === "market"
        ? SENT
        : state === "filled" && !fill
          ? {
              label: en("Fill unverified"),
              tone: "ended",
              summary: en(
                "The order’s inputs were spent, but this account has no matching swap credit.",
              ),
            }
          : ORDER_STATUS[state],
    sold,
    bought,
    rate: fill ? swapRate(sold, bought) : undefined,
    transaction: fill?.transactionHash,
    filledAt:
      fill?.block !== undefined ? format.blockTime?.(fill.block) : undefined,
    placedAt: record?.timestamp ?? Number(terms.auctionStart) * 1000,
    expiresAt: Number(terms.expiresAt) * 1000,
    minimum: floor.text,
  };
}

/**
 * A private-quote trade: what this account's leg paid and what the counterparty's leg paid it,
 * from the leg when it is known, else from the record saved when the trade settled.
 */
export function tradeSwap(
  { format }: SwapContext,
  record?: Activity,
  leg?: OwnLeg,
): Swap {
  const sold: SwapSide = record?.detail
    ? recorded(record)
    : leg?.sold
      ? shares(format, leg.sold.position, leg.sold.shares)
      : {};
  const fromLeg = leg
    ? shares(format, leg.receives.position, leg.receives.shares)
    : undefined;
  const symbol =
    fromLeg?.symbol ?? record?.swapTo ?? textSymbol(record?.received);
  const bought: Swap["bought"] = fromLeg?.text
    ? { ...fromLeg, state: "received" }
    : record?.received
      ? {
          symbol,
          text: record.received,
          value: textTokens(record.received, symbol),
          state: "received",
        }
      : { symbol, state: "unknown" };
  return {
    route: "rfq",
    status: {
      ...COMPLETE,
      summary:
        leg?.role === "maker"
          ? en("You filled a taker’s request in one private transaction.")
          : en(
              "A maker filled it in one private transaction, at the price quoted.",
            ),
    },
    sold,
    bought,
    rate: swapRate(sold, bought),
    transaction: record?.txHash || undefined,
    placedAt: record?.timestamp,
    maker: leg?.role === "maker",
  };
}

/**
 * A swap's own record whose order isn't among the account's orders: one sent a moment ago, while
 * the account reads it. A transaction hash records settlement.
 */
export function recordSwap(record: Activity, context: SwapContext): Swap {
  const { format } = context;
  const bought = {
    symbol: record.swapTo ?? textSymbol(record.received),
  };
  const base = {
    route: "market" as const,
    sold: recorded(record),
    placedAt: record.timestamp,
  };
  if (record.txHash) {
    const received = record.received
      ? {
          ...bought,
          text: record.received,
          value: textTokens(record.received, bought.symbol),
          state: "received" as const,
        }
      : { ...bought, state: "unknown" as const };
    return {
      ...base,
      status: COMPLETE,
      bought: received,
      rate: swapRate(base.sold, received),
      transaction: record.txHash,
    };
  }
  if (record.intent && format.now - record.timestamp < MARKET_LIFETIME_MS)
    return { ...base, status: SENT, bought: { ...bought, state: "awaiting" } };
  if (record.intent && !context.ordersRead)
    return {
      ...base,
      status: {
        label: en("Syncing"),
        tone: "pending",
        summary: en("Reading where its order stands."),
      },
      bought: { ...bought, state: "unknown" },
    };
  return {
    ...base,
    status: {
      label: en("Unknown"),
      tone: "ended",
      summary: en(
        "Sent to solvers. This record doesn’t name an order this device holds, so whether it filled isn’t known here.",
      ),
    },
    bought: { ...bought, state: "unknown" },
  };
}

/** Deduplicate an activity row only when its own order is already listed. */
export function listedAsOrder(record: Activity, intents: readonly OwnIntent[]) {
  const id = record.intent?.toLowerCase();
  return !!id && intents.some((intent) => lower(intent.id) === id);
}

/** The fields of an Activity row for a swap: its title, both sides with their logos, its status. */
export function swapRow(swap: Swap, hidden = false) {
  const amount = (side: SwapSide) =>
    side.text === undefined ? undefined : hidden ? "••••" : side.text;
  return {
    title: SWAP_TITLES[swap.route],
    status: swap.status.label,
    settled: swap.status.tone === "done",
    asset: swap.sold.symbol,
    swap: {
      sold: { symbol: swap.sold.symbol, text: amount(swap.sold) },
      bought: {
        symbol: swap.bought.symbol,
        text: amount(swap.bought),
        state: swap.bought.state,
      },
    },
  };
}

/**
 * An Activity row as a summary shows it (Overview's recent activity): a stablecoin's amount as
 * money, to the cent (`stableCentsText`). The Activity page and a row's detail keep every decimal.
 */
export function summaryRow<
  Row extends {
    amount?: string;
    swap?: { sold: { text?: string }; bought: { text?: string } };
  },
>(row: Row): Row {
  const cents = <Side extends { text?: string }>(side: Side): Side =>
    side.text === undefined
      ? side
      : { ...side, text: stableCentsText(side.text) };
  return {
    ...row,
    ...(row.amount && { amount: stableCentsText(row.amount) }),
    ...(row.swap && {
      swap: {
        ...row.swap,
        sold: cents(row.swap.sold),
        bought: cents(row.swap.bought),
      },
    }),
  };
}
