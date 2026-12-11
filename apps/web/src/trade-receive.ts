import { en } from "../../shared/i18n/core";
import { marketAuctionStart } from "./position-swap-quote";

/**
 * What a trade puts in the balance, after every fee the person pays, per route, in the bought
 * token's units and on the basis the fill credits it:
 *
 * - **Market swap**: an intent whose Dutch auction a solver fills. The adapter credits
 *   `amountAt(terms, fill time)`, from the order's opening (`startAmount`) down to its minimum
 *   (`endAmount`), and nothing comes off it: the adapter's `feeBps` of that credit, which the
 *   solver pays on top, is in the opening, as the solver's gas is: the quote less both, in the
 *   bought token (`marketAuctionStart`). The terms name that fee only while it is above 0. No
 *   relayer takes a fee for publishing the order, but one whose notes no committed root holds yet
 *   pays it to commit a root now, in the sold token on top of the sale. Not known exactly before
 *   the fill: at least the minimum, at most the opening.
 * - **Limit order**: the same intent with `startAmount = endAmount`, so a fill credits exactly
 *   that amount; the solver pays the protocol fee and gas out of what it makes.
 * - **Private quote**: a maker pays the taker one note of `buyShares`, worth `buyAssets`. The
 *   relayer that submits the pair is paid by a fee note in the leg (`RfqTaker.quoteFee`): today
 *   always in shares of the sold position, on top of the sale, so nothing comes off what arrives.
 *   The RFQ adapter itself takes no fee. Exact.
 *
 * A split before an order (its note is broken first) pays its relayer in the sold token too.
 *
 * Every figure here is in token base units: what the person receives rounds down, what they pay
 * rounds up, and Activity's "Received" reads the same quantities afterwards (`activity-swaps.ts`:
 * an intent's `IntentFilled.credit`, a trade's received note).
 */

export type TradeRoute = "market" | "limit" | "rfq";

export interface TokenUnits {
  symbol: string;
  decimals: number;
}

/** One fee the person pays on a trade, in base units of the token it is charged in. */
export interface TradeFee extends TokenUnits {
  /** "Relayer fee", "Solver gas", "Protocol fee", "Network cost", "Spread". */
  label: string;
  /** 0 when there is none. */
  amount: bigint;
  /**
   * `buy`: it comes out of what the trade pays, so what lands is that much less.
   * `sell`: it is paid in the sold token on top of the sale; what lands is untouched.
   */
  side: "buy" | "sell";
  /** Its amount couldn't be priced, such as gas without a gas price: it counts as none here. */
  unpriced?: boolean;
}

/** A relayer's fee in the sold token: a split's, or a root it commits now. */
export type SellFee = TokenUnits & { amount?: bigint };

export interface TradeReceive {
  route: TradeRoute;
  /**
   * What the trade pays before the fees that come out of it: the market quote, the order's
   * amount at its limit, the maker's quote. Absent for a market order priced by hand.
   */
  gross?: bigint;
  fees: TradeFee[];
  /**
   * After every fee, in the bought token: exactly what lands (a private quote, a limit order), or
   * the least a fill credits (a market swap's minimum).
   */
  net: bigint;
  /** A market swap: what its auction opens at after every fee, the most a fill credits. */
  expected?: bigint;
  /** Whether `net` is exactly what lands. */
  exact: boolean;
}

/** `gross` less the fees that come out of it, never below zero. */
export function netAfterFees(gross: bigint, fees: readonly TradeFee[]): bigint {
  const net = fees.reduce(
    (left, fee) => (fee.side === "buy" ? left - fee.amount : left),
    gross,
  );
  return net > 0n ? net : 0n;
}

/** `a × b / c`, rounded up: for what the person pays. */
const mulDivUp = (a: bigint, b: bigint, c: bigint) => (a * b + c - 1n) / c;

/** A token's symbol and decimals, and nothing else of the position they come from. */
const units = ({ symbol, decimals }: TokenUnits): TokenUnits => ({
  symbol,
  decimals,
});

/** A split's relayer fee, paid in the sold token on top of the sale. */
const relayer = (fee: SellFee | undefined) =>
  fee
    ? ({
        label: en("Relayer fee"),
        amount: fee.amount ?? 0n,
        side: "sell",
        ...units(fee),
      } satisfies TradeFee)
    : undefined;

/**
 * A market swap. `quote` is what the market pays for the sale now (none for a minimum entered by
 * hand), `solverGas` a solver's gas for the fill in the bought token (unknown without a gas
 * price: then it counts as none, as the auction's opening does), `feeBps` the intent adapter's
 * fee read from the chain. `start` is the order's `startAmount`: the opening, or the minimum when
 * the opening is lower (the auction then never moves). `relayFee` is a split's or a root
 * commit's, in the sold token.
 */
export function marketReceive({
  quote,
  minimum,
  feeBps,
  solverGas,
  buy,
  relayFee,
}: {
  quote?: bigint;
  minimum: bigint;
  feeBps: number;
  solverGas?: bigint;
  buy: TokenUnits;
  relayFee?: SellFee;
}): TradeReceive & { start: bigint } {
  const fee = relayer(relayFee);
  if (!quote || quote <= 0n)
    return {
      route: "market",
      fees: fee ? [fee] : [],
      net: minimum,
      exact: false,
      start: minimum,
    };
  const priced = solverGas ?? 0n;
  const gas = priced < 0n ? 0n : priced > quote ? quote : priced;
  const opening = marketAuctionStart(quote, feeBps, gas);
  const fees: TradeFee[] = [
    {
      label: en("Solver gas"),
      amount: gas,
      side: "buy",
      ...units(buy),
      ...(solverGas === undefined ? { unpriced: true } : {}),
    },
    // What the adapter's fee takes of the quote, named only while there is one: the opening is
    // the rest divided by 1 + fee, so the opening's rounding counts here, never in what is
    // received.
    ...(quote - gas - opening > 0n
      ? [
          {
            label: en("Protocol fee"),
            amount: quote - gas - opening,
            side: "buy",
            ...units(buy),
          } satisfies TradeFee,
        ]
      : []),
    ...(fee ? [fee] : []),
  ];
  return {
    route: "market",
    gross: quote,
    fees,
    net: minimum,
    expected: opening > minimum ? opening : undefined,
    exact: false,
    start: opening > minimum ? opening : minimum,
  };
}

/** A limit order of `amount` at its price: a fill credits exactly that. */
export function limitReceive({
  amount,
  relayFee,
}: {
  amount: bigint;
  relayFee?: SellFee;
}): TradeReceive & { start: bigint } {
  const fee = relayer(relayFee);
  return {
    route: "limit",
    gross: amount,
    fees: fee ? [fee] : [],
    net: amount,
    exact: true,
    start: amount,
  };
}

/** What of a maker's quote the receive side needs. */
export interface QuotedAmounts {
  buyPosition: string;
  buyShares: bigint;
  /** `buyShares` redeemed, in the bought token: what the maker's note is worth. */
  buyAssets: bigint;
  /** The relayer's fee, in shares of `feePosition`. */
  feeShares: bigint;
  /** The position the relayer's fee is paid in; the sold one when absent. */
  feePosition?: string;
  costs?: { network: bigint; spread: bigint };
}

const same = (a: string | undefined, b: string) =>
  a !== undefined && a.toLowerCase() === b.toLowerCase();

/** The relayer's fee comes out of the bought position. */
export const feeFromBought = (offer: QuotedAmounts) =>
  same(offer.feePosition, offer.buyPosition);

/**
 * The relayer's fee in the bought token, when it is paid from the bought position: its shares at
 * the quote's own share price, rounded up.
 */
export function boughtFee(offer: QuotedAmounts): bigint {
  if (!feeFromBought(offer) || offer.feeShares <= 0n) return 0n;
  if (offer.buyShares <= 0n) return offer.buyAssets;
  const fee = mulDivUp(offer.feeShares, offer.buyAssets, offer.buyShares);
  return fee > offer.buyAssets ? offer.buyAssets : fee;
}

/** Exactly what a maker's quote puts in the balance: its amount, less a fee paid from it. */
export const quoteNet = (offer: QuotedAmounts) =>
  offer.buyAssets - boughtFee(offer);

/**
 * A private quote's terms. `sell` names the sold token and the relayer's fee in its units
 * (shares converted up); unused when the fee is paid from the bought position.
 */
export function rfqReceive(
  offer: QuotedAmounts,
  tokens: { sell: TokenUnits & { fee: bigint }; buy: TokenUnits },
): TradeReceive {
  const fee: TradeFee = feeFromBought(offer)
    ? {
        label: en("Relayer fee"),
        amount: boughtFee(offer),
        side: "buy",
        ...units(tokens.buy),
      }
    : {
        label: en("Relayer fee"),
        amount: offer.feeShares > 0n ? tokens.sell.fee : 0n,
        side: "sell",
        ...units(tokens.sell),
      };
  const fees = fee.amount > 0n || !offer.costs ? [fee] : [];
  const { network = 0n, spread = 0n } = offer.costs ?? {};
  if (offer.costs)
    fees.unshift(
      {
        label: en("Network cost"),
        amount: network,
        side: "buy",
        ...units(tokens.buy),
      },
      {
        label: en("Spread"),
        amount: spread,
        side: "buy",
        ...units(tokens.buy),
      },
    );
  const gross = offer.buyAssets + network + spread;
  const net = netAfterFees(gross, fees);
  return {
    route: "rfq",
    gross,
    fees,
    net,
    exact: true,
  };
}
