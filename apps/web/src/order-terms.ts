import { currentLocale, en, say, t } from "../../shared/i18n/core";
import { formatTokenAmount, type AmountRounding } from "./token-amount";
import type {
  TokenUnits,
  TradeFee,
  TradeReceive,
  TradeRoute,
} from "./trade-receive";

/** One row of an order's terms: short, with the exact figure or the why in its tooltip. */
export interface OrderTerm {
  label: string;
  value: string;
  /** Shown on hover and read with the value: an exact amount, or what the row means. */
  title?: string;
  emphasis?: boolean;
}

const time = (ms: number) =>
  new Date(ms).toLocaleTimeString(currentLocale(), {
    hour: "numeric",
    minute: "2-digit",
  });
const dayStart = (ms: number) => {
  const day = new Date(ms);
  day.setHours(0, 0, 0, 0);
  return day.getTime();
};

/**
 * When an order expires, said as a person would: "Today, 9:57 PM", "Tomorrow, 9:57 AM", or
 * "Nov 30, 9:57 PM" (with the year when it isn't this one), in local time.
 */
export function expiryText(ms: number, now = Date.now()): string {
  const days = Math.round((dayStart(ms) - dayStart(now)) / 86_400_000);
  if (days === 0) return t("Today, {time}", { time: time(ms) });
  if (days === 1) return t("Tomorrow, {time}", { time: time(ms) });
  return new Date(ms).toLocaleString(currentLocale(), {
    month: "short",
    day: "numeric",
    year:
      new Date(ms).getFullYear() === new Date(now).getFullYear()
        ? undefined
        : "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/** "99.19161 DAI", and its exact amount for the tooltip when the display rounds it. */
export function reviewAmount(
  value: bigint,
  decimals: number,
  symbol: string,
  rounding: AmountRounding,
) {
  const shown = `${formatTokenAmount(value, decimals, symbol, rounding)} ${symbol}`;
  const exact = `${exactUnits(value, decimals)} ${symbol}`;
  return { text: shown, title: exact === shown ? undefined : exact };
}

/** Every digit, grouped: what the order holds to, for the tooltip. */
function exactUnits(value: bigint, decimals: number) {
  const unit = 10n ** BigInt(decimals);
  const whole = (value / unit).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const fraction = decimals
    ? (value % unit).toString().padStart(decimals, "0").replace(/0+$/, "")
    : "";
  return fraction ? `${whole}.${fraction}` : whole;
}

/** What the trade pays before fees, by route. */
const GROSS: Record<TradeRoute, { label: string; why: string }> = {
  market: {
    label: en("Market quote"),
    why: en("What the market pays for your sale now, before fees."),
  },
  limit: {
    label: en("At your limit"),
    why: en("What your sale brings at your limit price, before fees."),
  },
  rfq: {
    label: en("Maker pays"),
    why: en("The maker’s quote: the note it pays you, before fees."),
  },
};
/** The row that says, after every fee, what lands in the balance. */
const NET: Record<TradeRoute, { label: string; why: string }> = {
  market: {
    label: en("You receive at least"),
    why: en("After every fee: your minimum. A fill never credits less."),
  },
  limit: {
    label: en("You receive exactly"),
    why: en("After every fee: a fill credits exactly this."),
  },
  rfq: {
    label: en("You receive exactly"),
    why: en(
      "After every fee: the maker pays exactly this, in one private transaction.",
    ),
  },
};

/** "Every digit. Why", or only why when the shown amount is already exact. */
const titled = (exact: string | undefined, why: string) =>
  exact ? `${exact}. ${say(why)}` : why;

/**
 * One fee as the terms say it: "None"; "−0.49 DAI" when it comes out of what is received; or
 * "0.42 USDC · on top of your sale" when it is charged in the sold token. Rounded up, with every
 * digit and the token it is charged in in the tooltip.
 */
export function feeTerm(fee: TradeFee, route: TradeRoute): OrderTerm {
  if (fee.unpriced)
    return {
      label: fee.label,
      value: en("Not priced"),
      title: en(
        "The gas price couldn’t be read, so the auction opens at the quote less the protocol fee. A solver fills once it falls enough to pay its gas, never below your minimum.",
      ),
    };
  if (fee.amount <= 0n)
    return {
      label: fee.label,
      value: en("None"),
      title:
        fee.label === "Relayer fee"
          ? route === "rfq"
            ? en("No relayer is paid: your wallet submits the trade.")
            : en(
                "No relayer takes a fee from this order: it is published for free and solvers fill it.",
              )
          : undefined,
    };
  const shown = `${formatTokenAmount(fee.amount, fee.decimals, fee.symbol, "up")} ${fee.symbol}`;
  const exact = `${exactUnits(fee.amount, fee.decimals)} ${fee.symbol}`;
  if (fee.side === "sell") {
    const title = en`${exact}, charged in ${fee.symbol}: paid from your ${fee.symbol} on top of what you sell. Nothing comes out of what you receive.`;
    return {
      label: fee.label,
      value: en`${shown} · on top of your sale`,
      title,
    };
  }
  const title =
    fee.label === "Solver gas"
      ? en`${exact}, charged in ${fee.symbol}. The swap’s one transaction is the solver’s fill, and the solver pays its gas: the auction opens below the quote by it.`
      : fee.label === "Protocol fee"
        ? en`${exact}, charged in ${fee.symbol}. The solver pays the protocol fee on top of what you receive, so the auction opens below the quote by it.`
        : en`${exact}, charged in ${fee.symbol}. It comes out of what you receive.`;
  return {
    label: fee.label,
    value: `−${shown}`,
    title,
  };
}

/**
 * A trade's arithmetic, as its terms show it: what it pays before fees, each fee with the token
 * it is charged in, then in bold what lands after every fee: exactly (a private quote, a limit
 * order) or at least (a market swap, after its expected amount, where its auction opens).
 */
export function receiveTerms(
  receive: TradeReceive,
  buy: TokenUnits,
): OrderTerm[] {
  const { route } = receive;
  const amount = (value: bigint, rounding: AmountRounding = "nearest") =>
    reviewAmount(value, buy.decimals, buy.symbol, rounding);
  const rows: OrderTerm[] = [];
  if (receive.gross !== undefined) {
    const gross = amount(receive.gross);
    const source = receive.fees.some((fee) => fee.label === "Network cost")
      ? GROSS.market
      : GROSS[route];
    rows.push({
      label: source.label,
      value: gross.text,
      title: titled(gross.title, source.why),
    });
  }
  rows.push(...receive.fees.map((fee) => feeTerm(fee, route)));
  if (receive.expected !== undefined) {
    const expected = amount(receive.expected);
    rows.push({
      label: en("Expected"),
      value: expected.text,
      title: titled(
        expected.title,
        en(
          "After every fee: where the auction opens, the most a fill credits. Solvers usually fill within seconds of it.",
        ),
      ),
    });
  }
  // A market swap's is its minimum: never shown above it.
  const net = amount(receive.net, route === "market" ? "down" : "nearest");
  rows.push({
    label: NET[route].label,
    value: net.text,
    title: titled(net.title, NET[route].why),
    emphasis: true,
  });
  return rows;
}

/**
 * A swap's or limit order's terms, as its review lists them: what it pays before fees, each fee,
 * what it receives after them (a swap's expected amount and its minimum, a limit order's exact
 * amount), a swap's auction from its opening down to that minimum, what one way of placing it
 * adds, then how it fills, when it expires, and who pays the network gas, unless a Solver gas row
 * says it already. Amounts show at the app's precision (`formatTokenAmount`): minimums rounded
 * down, fees up, the rest to the nearest, with the exact amount in their tooltip.
 */
export function orderTerms({
  symbol,
  decimals,
  receive,
  auctionSeconds,
  expiresAt,
  now,
  added = [],
  network,
}: {
  /** The bought token. */
  symbol: string;
  decimals: number;
  /**
   * What the order receives after fees (`marketReceive`, `limitReceive`), and where its auction
   * opens (`start`): above its minimum for a swap, equal for a limit order.
   */
  receive: TradeReceive & { start: bigint };
  auctionSeconds: number;
  /** When it expires, in milliseconds. */
  expiresAt: number;
  /** The person's clock, for "Today". */
  now?: number;
  /** Rows one way of placing it adds, such as what it holds until it closes. */
  added?: readonly OrderTerm[];
  /** The network cost row. */
  network: OrderTerm;
}): OrderTerm[] {
  const { net: minimum, start } = receive;
  const floor = reviewAmount(minimum, decimals, symbol, "down");
  const opening = reviewAmount(start, decimals, symbol, "nearest");
  const plain = (value: bigint) =>
    formatTokenAmount(value, decimals, symbol, "nearest");
  return [
    ...receiveTerms(receive, { symbol, decimals }),
    ...(start > minimum
      ? [
          {
            label: en("Auction"),
            value: t("{start} → {minimum} over {seconds} s", {
              start: plain(start),
              minimum: floor.text,
              seconds: auctionSeconds,
            }),
            title: en`Opens at ${opening.title ?? opening.text}: the quote less fees and solver gas. Falls to your minimum over ${auctionSeconds} seconds.`,
          },
        ]
      : []),
    ...added,
    { label: en("Fill"), value: en("Whole order, any solver") },
    {
      label: en("Expires"),
      value: expiryText(expiresAt, now),
      title: new Date(expiresAt).toLocaleString(currentLocale(), {
        dateStyle: "medium",
        timeStyle: "short",
      }),
    },
    // Gas is said once: by the Solver gas row where the terms have one.
    ...(receive.fees.some((fee) => fee.label === "Solver gas")
      ? []
      : [network]),
  ];
}
