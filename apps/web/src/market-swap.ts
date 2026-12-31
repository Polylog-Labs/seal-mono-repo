import { en, say, t } from "../../shared/i18n/core";
import { useSyncExternalStore } from "react";
import type { ReviewStep } from "./components/ReviewSteps";
import type { ActionReviewDetails } from "./components/FundsReview";
import { intentAmountAt } from "./use-intent-book";
import { bucketDeadline } from "./intent-timeout";
import { stepDurationText } from "./rfq-progress";
import { tokenAmountText, type AmountRounding } from "./token-amount";

/**
 * A market swap after Submit, step by step, as a deposit's stages are listed: its proof, its
 * listing in the relayer's order book, its Dutch auction falling to the minimum, a solver's fill
 * and the balance that fill updates. Every step comes from something observed: the proof and the
 * publish returning, the relayer's book (GET /relay/intents) listing it, the intent adapter's
 * events (`wallet.intents()`), and the fill's pool event once the account's sync read it. Only
 * the countdowns are local, from the order's own `auctionEnd` and `expiresAt`. Pure, apart from
 * the one store at the end that the app writes and the Swap page's panel reads.
 */

/** Keep the same expiry buckets and minimum. Only a falling Base market
 * auction starts earlier and reaches its floor sooner. */
export function orderSchedule(
  chainId: number,
  market: boolean,
  falling: boolean,
  now: bigint,
  lifetime: number,
) {
  const fast = chainId === 8453 && market && falling;
  const auctionStart = now + (fast ? 8n : 20n);
  const duration = falling ? (fast ? 20n : 60n) : 0n;
  return {
    auctionStart,
    auctionEnd: auctionStart + duration,
    expiresAt: bucketDeadline(now + 20n, lifetime),
  };
}

/** What a swap's and a limit order's reviews say about where the order goes. */
export const SWAP_ORDER_NOTE = en(
  "Your funds stay in your account until a solver fills the order. The order is published without your address or balance.",
);
export const LIMIT_ORDER_NOTE = en(
  "The order waits until a solver fills it at your price or better, or until it expires. Your funds stay in your account meanwhile, and the order is published without your address or balance.",
);
/**
 * Who the trade looks like it came from. Honest about the limit: the assets, amounts and timing
 * are public, so the cover is only as good as the crowd using the pool.
 */
export const ORDER_PRIVACY_NOTE = en(
  "On chain, this trade comes from SEAL, not from you: nobody can see it was yours. Its amounts and timing are public, so how well that hides you depends on how many others use the pool.",
);
/** A swap's or a limit order's review note: where its funds wait, then who it looks like. */
export const orderReviewNote = (market: boolean) =>
  `${say(market ? SWAP_ORDER_NOTE : LIMIT_ORDER_NOTE)}\n${say(ORDER_PRIVACY_NOTE)}`;

/** The steps, in order: each one's title once done, and while it runs or waits when they differ. */
export const MARKET_SWAP_STEPS: readonly Omit<ReviewStep, "detail">[] = [
  {
    title: en("Proof generated"),
    running: en("Generating proof"),
    waiting: en("Generate proof"),
  },
  {
    title: en("Published to solvers"),
    running: en("Publishing to solvers"),
    waiting: en("Publish to solvers"),
  },
  { title: en("Auction") },
  { title: en("Filled by a solver") },
  { title: en("Private balance updated") },
];

/** Where an intent stands, as `wallet.intents()` reads it. */
export type MarketSwapStatus =
  | "prepared"
  | "open"
  | "filled"
  | "cancelled"
  | "expired"
  | "withdrawn";

export interface MarketSwap {
  /** The intent's id. */
  id: string;
  chainId: number;
  terms: import("./order-history").ListedOrder["terms"];
  /** What it sells: the amount as entered, so "Try again" can put the trade back. */
  sell: { position: string; symbol: string; amount: string };
  buy: { position: string; symbol: string; decimals: number };
  /** When proving started, when the proof was ready and when a relayer listed it, in ms. */
  provingAt: number;
  provedAt: number;
  publishedAt: number;
  /** When the relayer's order book (GET /relay/intents) first listed it. */
  listedAt?: number;
  /** A read of the relayer's order book failed while it was open. */
  bookUnreachable?: boolean;
  /** Its status as the account last read it (`wallet.intents()`). */
  status: MarketSwapStatus;
  /** When the account first read it filled, in ms. */
  filledAt?: number;
  /**
   * The fill, once the account's sync read its pool event: the transaction, what it credited in
   * the bought token, and when its block was made (ms), when known.
   */
  fill?: { transactionHash: string; received?: bigint; at?: number };
  /** The review it was confirmed from: the panel keeps showing the trade and its terms. */
  review?: ActionReviewDetails;
}

/**
 * - `auction`: listed, its price falling from the quote to the minimum.
 * - `waiting`: at the minimum, fillable until it expires.
 * - `filled`: a solver filled it; the account's sync hasn't read the fill yet.
 * - `settled`: the sync read the fill: the balance has it.
 * - `expiring`: past its expiry here, until a sync confirms it and frees its funds.
 * - `expired`: the sync read it expired: its funds are back in the balance.
 * - `closed`: cancelled, or another action spent its notes.
 */
export type MarketSwapPhase =
  | "auction"
  | "waiting"
  | "filled"
  | "settled"
  | "expiring"
  | "expired"
  | "closed";

export function marketSwapPhase(
  swap: MarketSwap,
  now = Date.now(),
): MarketSwapPhase {
  if (swap.fill) return "settled";
  if (swap.status === "filled") return "filled";
  if (swap.status === "expired") return "expired";
  if (swap.status === "cancelled" || swap.status === "withdrawn")
    return "closed";
  // The adapter fills it while the block's time is at most `expiresAt`.
  if (now > Number(swap.terms.expiresAt) * 1000) return "expiring";
  if (now < Number(swap.terms.auctionEnd) * 1000) return "auction";
  return "waiting";
}

/** Still moving: neither in the balance nor over. */
export const marketSwapRunning = (
  swap: MarketSwap | undefined,
  now = Date.now(),
) => {
  const phase = swap && marketSwapPhase(swap, now);
  return (
    phase === "auction" ||
    phase === "waiting" ||
    phase === "filled" ||
    phase === "expiring"
  );
};

/** "42 s" under a minute, "4:12" from one. */
export function countdownText(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  if (seconds < 60) return t("{seconds} s", { seconds });
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** The step each phase runs (or stopped at); past the last step once it's in the balance. */
const ACTIVE: Record<MarketSwapPhase, number> = {
  auction: 2,
  waiting: 3,
  expiring: 3,
  expired: 3,
  closed: 3,
  filled: 4,
  settled: MARKET_SWAP_STEPS.length,
};

/** When the fill happened, as best known: its block's time, else when the account read it. */
const filledAt = (swap: MarketSwap) => swap.fill?.at ?? swap.filledAt;

/** The list to show at `now`, the index of the running (or failed) step, and the phase. */
export function marketSwapSteps(
  swap: MarketSwap,
  now = Date.now(),
): {
  steps: ReviewStep[];
  active: number;
  failed: boolean;
  phase: MarketSwapPhase;
  fraction: number;
} {
  const phase = marketSwapPhase(swap, now);
  const active = ACTIVE[phase];
  const { terms, buy, sell } = swap;
  const amount = (value: bigint, rounding: AmountRounding) =>
    tokenAmountText(value, buy.decimals, buy.symbol, rounding);
  const auctionEnd = Number(terms.auctionEnd) * 1000;
  const auctionStart = Number(terms.auctionStart) * 1000;
  const expiresAt = Number(terms.expiresAt) * 1000;
  const falls = terms.startAmount > terms.endAmount;
  const publishing = stepDurationText(swap.publishedAt - swap.provedAt);
  const fill = filledAt(swap);
  const auction = (): string | undefined => {
    if (active < 2) return undefined;
    if (active === 2)
      return falls
        ? t("Now {amount} · {countdown} → minimum", {
            amount: amount(
              intentAmountAt(terms, BigInt(Math.floor(now / 1000))),
              "nearest",
            ),
            countdown: countdownText(auctionEnd - now),
          })
        : t("At your minimum, {amount}", {
            amount: amount(terms.endAmount, "down"),
          });
    // Filled before the price reached the minimum: nothing more to say here.
    return fill !== undefined && fill < auctionEnd
      ? undefined
      : t("Reached your minimum");
  };
  const filled = (): string | undefined => {
    switch (phase) {
      case "waiting":
        return t("Waiting for a solver · expires in {countdown}", {
          countdown: countdownText(expiresAt - now),
        });
      case "expiring":
        return t("Expired · releasing your {symbol}", { symbol: sell.symbol });
      case "expired":
        return t("Not filled before it expired");
      case "closed":
        return swap.status === "cancelled"
          ? t("Cancelled")
          : t("Its funds went to another action");
      case "filled":
      case "settled":
        return fill === undefined
          ? undefined
          : t("After {duration}", {
              duration: stepDurationText(fill - swap.publishedAt, true),
            });
      default:
        return undefined;
    }
  };
  const details: (string | undefined)[] = [
    stepDurationText(swap.provedAt - swap.provingAt),
    swap.listedAt === undefined
      ? publishing
      : t("In the relayer’s order book · {duration}", { duration: publishing }),
    auction(),
    filled(),
    phase === "filled"
      ? t("Updating your balance")
      : phase === "settled" && swap.fill?.received !== undefined
        ? t("Received {amount}", {
            amount: amount(swap.fill.received, "nearest"),
          })
        : undefined,
  ];
  return {
    steps: MARKET_SWAP_STEPS.map((step, index) =>
      details[index] ? { ...step, detail: details[index] } : { ...step },
    ),
    active,
    failed: phase === "expired" || phase === "closed",
    phase,
    fraction:
      phase === "auction" && auctionEnd > auctionStart
        ? Math.max(0, (now - auctionStart) / (auctionEnd - auctionStart))
        : 0,
  };
}

/** The panel's title. */
export function marketSwapTitle(swap: MarketSwap, now = Date.now()): string {
  const phase = marketSwapPhase(swap, now);
  return phase === "filled" || phase === "settled"
    ? en("Swap filled")
    : phase === "expired" || phase === "closed"
      ? en("Swap not filled")
      : en("Swap in progress");
}

/** What ended it, once it ended unfilled, and why when that is known. */
export function marketSwapOutcome(
  swap: MarketSwap,
  now = Date.now(),
): { text: string; why?: string } | undefined {
  const phase = marketSwapPhase(swap, now);
  const symbol = swap.sell.symbol;
  if (phase === "expired")
    return {
      text: en`Not filled. Your ${symbol} is back in your balance.`,
      why:
        swap.listedAt === undefined && swap.bookUnreachable
          ? en("The relayer’s order book wasn’t reachable while it was open.")
          : en("No solver filled it at your minimum before it expired."),
    };
  if (phase === "closed")
    return swap.status === "cancelled"
      ? { text: en`Cancelled. Your ${symbol} is back in your balance.` }
      : { text: en("Not filled. Another action spent its funds first.") };
  return undefined;
}

/** A short line for screen readers when the phase changes: never the ticking countdown. */
export function marketSwapAnnouncement(phase: MarketSwapPhase, symbol: string) {
  return {
    auction: en("Published. The auction is running."),
    waiting: en("At your minimum. Waiting for a solver."),
    filled: en("Filled by a solver. Updating your balance."),
    settled: en("Swap filled. Your balance is updated."),
    expiring: en`Expired. Releasing your ${symbol}.`,
    expired: en`Not filled. Your ${symbol} is back in your balance.`,
    closed: en("Not filled."),
  }[phase];
}

// --- Observations: each moves the swap on, never back. ---------------------------------------

export function startMarketSwap(
  swap: Omit<MarketSwap, "status" | "review">,
): MarketSwap {
  return { ...swap, status: "open" };
}

/** Its status as `wallet.intents()` read it. A fill is final: a later read can't undo it. */
export function withSwapStatus(
  swap: MarketSwap,
  status: MarketSwapStatus,
  now = Date.now(),
): MarketSwap {
  if (status === swap.status || swap.status === "filled" || swap.fill)
    return swap;
  return {
    ...swap,
    status,
    filledAt: status === "filled" ? (swap.filledAt ?? now) : swap.filledAt,
  };
}

/** A read of the relayer's order book: the ids it lists, or a failed read. */
export function withSwapListing(
  swap: MarketSwap,
  read: { listed: ReadonlySet<string> } | { failed: true },
  now = Date.now(),
): MarketSwap {
  if ("failed" in read) {
    const phase = marketSwapPhase(swap, now);
    return swap.bookUnreachable || (phase !== "auction" && phase !== "waiting")
      ? swap
      : { ...swap, bookUnreachable: true };
  }
  return swap.listedAt === undefined && read.listed.has(swap.id.toLowerCase())
    ? { ...swap, listedAt: now }
    : swap;
}

/** The fill's pool event, read by the account's sync. */
export function withSwapFill(
  swap: MarketSwap,
  fill: NonNullable<MarketSwap["fill"]>,
): MarketSwap {
  return swap.fill ? swap : { ...swap, fill };
}

// The one market swap being followed, written by the app and read by the Swap page's panel.
let current: MarketSwap | undefined;
const listeners = new Set<() => void>();

export function readMarketSwap() {
  return current;
}

export function setMarketSwap(next: MarketSwap | undefined) {
  if (next === current) return;
  current = next;
  for (const listener of listeners) listener();
}

/** Applies `update` to the swap `id`; any other swap is left alone. */
export function updateMarketSwap(
  id: string,
  update: (swap: MarketSwap) => MarketSwap,
) {
  if (current && current.id.toLowerCase() === id.toLowerCase())
    setMarketSwap(update(current));
}

/**
 * When `id` (what a confirmed review returned) is the swap being followed, keeps the review it was
 * confirmed from, to show beside its steps, and returns its id.
 */
export function showMarketSwap(
  id: unknown,
  review: ActionReviewDetails,
): string | undefined {
  if (
    typeof id !== "string" ||
    !current ||
    current.id.toLowerCase() !== id.toLowerCase()
  )
    return undefined;
  setMarketSwap({ ...current, review });
  return current.id;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useMarketSwap() {
  return useSyncExternalStore(subscribe, readMarketSwap, readMarketSwap);
}
