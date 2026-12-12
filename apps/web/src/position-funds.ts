import { parseUnits } from "ethers";
import { en, plural, say, t } from "../../shared/i18n/core";

/**
 * Each token is held in up to two positions, Idle and Aave, and the Overview adds them up. A sale
 * or a withdrawal spends notes of one position: notes of two positions never go into one order or
 * one withdrawal. An open order holds its notes until it fills, expires or is cancelled, and an
 * action in flight (a payment waiting for its batch, or one the chain hasn't taken yet) spends
 * whole notes, so their change is back only once it settles. These say what each position can pay
 * now and, when an amount doesn't fit the chosen one, why, with the one-click ways out, before any
 * proof is asked for.
 */

export type FundsMode = "idle" | "aave";

/** An open order holding notes of a position. */
export interface HoldingOrder {
  id: string;
  /** What its notes are worth, in token units. */
  assets: bigint;
  /** When it stops being fillable, in ms. */
  expiresAt: number;
}

/** One action in flight over a position's notes, as the form names it. */
export interface InFlightAction {
  /** Its in-flight record. */
  id: string;
  /** A batch slot waiting for its batch: `Send now` sends it at once, for the normal fee. */
  batch: boolean;
  /** What its input notes are worth, in token units. */
  assets: bigint;
  /** What it pays, as its review said it ("5 USDC"), where this device saved it. */
  amount?: string;
  /** Who it pays, by name or short address. */
  to?: string;
  /** When its batch must settle by, as a time of day ("5:58 PM"). */
  by?: string;
}

/** What the position's actions in flight spend: notes on their way out, none of it free now. */
export interface InFlightHold {
  /** What their input notes are worth, in token units: in no figure of `PositionFunds` else. */
  assets: bigint;
  /** What of it comes back to the account as change once they settle, in token units. */
  change: bigint;
  actions: readonly InFlightAction[];
}

export const NOTHING_IN_FLIGHT: InFlightHold = {
  assets: 0n,
  change: 0n,
  actions: [],
};

export interface PositionFunds {
  id: string;
  mode: FundsMode;
  /** Everything in the position, in token units, notes held by open orders included; never the
   * notes actions in flight spend (`inFlight`). */
  total: bigint;
  /** What open orders hold of it. */
  held: bigint;
  orders: readonly HoldingOrder[];
  inFlight: InFlightHold;
}

/** A typed amount in token units, extra decimals cut; zero when it isn't a number. */
export function typedUnits(text: string, decimals: number) {
  const [whole = "", fraction = ""] = text.split(".");
  try {
    return parseUnits(
      `${whole || "0"}.${fraction.slice(0, decimals) || "0"}`,
      decimals,
    );
  } catch {
    return 0n;
  }
}

/** What a position can pay now: its balance less what open orders hold (actions in flight
 * already left it). */
export const freeFunds = (funds: PositionFunds) =>
  funds.total > funds.held ? funds.total - funds.held : 0n;

/** A position's name beside an amount, as elsewhere in the app ("USDC · Aave"). */
export const fundsName = (mode: FundsMode) =>
  mode === "idle" ? en("Idle") : en("Aave");

/** The position a sale or withdrawal starts from: the one with the most free, the first on a tie. */
export function largestFunds<T extends PositionFunds>(
  funds: readonly T[],
): T | undefined {
  return funds.reduce<T | undefined>(
    (best, p) => (!best || freeFunds(p) > freeFunds(best) ? p : best),
    undefined,
  );
}

/**
 * The position to spend from: `preferred` (picked by hand, or already shown) while it holds
 * anything, else the one with the most free. A drained position never stays chosen while the
 * other holds the token.
 */
export function spendFrom<T extends PositionFunds>(
  funds: readonly T[],
  preferred?: string,
): T | undefined {
  const kept = funds.find((p) => p.id === preferred);
  return kept && (kept.total > 0n || funds.every((p) => p.total === 0n))
    ? kept
    : largestFunds(funds);
}

/**
 * The position a send of `amount` (token units) pays from. Notes of two positions never go into
 * one payment, so it is one that pays the whole amount on its own: `preferred` when it does, else
 * the one with the most free that does. When none does, or before an amount is typed, as
 * `spendFrom`: an empty position is never kept while the other holds the token.
 */
export function sendFrom<T extends PositionFunds>(
  funds: readonly T[],
  amount: bigint,
  preferred?: string,
): T | undefined {
  const kept = funds.find((p) => p.id === preferred);
  if (amount > 0n) {
    if (kept && freeFunds(kept) >= amount) return kept;
    const fits = largestFunds(funds.filter((p) => freeFunds(p) >= amount));
    if (fits) return fits;
  }
  return spendFrom(funds, preferred);
}

/**
 * Each position's funds from the account's notes. An open order holds its whole input notes, so
 * a position's held part is what those notes are worth at the position's share price, never more
 * than its balance (as the swap ticket's "in orders" figure).
 */
export function positionFunds({
  positions,
  balances,
  notes,
  orders,
  inFlight = {},
}: {
  positions: readonly { id: string; mode: string }[];
  /** Each position's balance, in token units and shares. */
  balances: Readonly<
    Record<string, { assets: bigint; shares: bigint } | undefined>
  >;
  /** The account's spendable notes: the position they are in, their value in shares, and their
   * nullifier (`leaf`), which names one note where commitments repeat. */
  notes: readonly { asset: bigint; value: bigint; leaf: bigint }[];
  /** The account's open orders: their input notes, and their expiry in seconds. */
  orders: readonly {
    id: string;
    notes: readonly bigint[];
    expiresAt: bigint | number;
  }[];
  /** What each position's actions in flight spend, by position id. */
  inFlight?: Readonly<Record<string, InFlightHold | undefined>>;
}): Record<string, PositionFunds> {
  const byLeaf = new Map(notes.map((note) => [note.leaf, note]));
  return Object.fromEntries(
    positions.map((position) => {
      const balance = balances[position.id];
      const total = balance?.assets ?? 0n;
      const worth = (shares: bigint) =>
        balance?.shares ? (shares * balance.assets) / balance.shares : 0n;
      const holding = orders
        .map((order) => ({
          id: order.id,
          shares: order.notes.reduce((sum, leaf) => {
            const note = byLeaf.get(leaf);
            return note && note.asset === BigInt(position.id)
              ? sum + note.value
              : sum;
          }, 0n),
          expiresAt: Number(order.expiresAt) * 1000,
        }))
        .filter((order) => order.shares > 0n);
      const shares = holding.reduce((sum, order) => sum + order.shares, 0n);
      const held = worth(shares) > total ? total : worth(shares);
      return [
        position.id,
        {
          id: position.id,
          mode: position.mode === "idle" ? "idle" : "aave",
          total,
          held,
          orders: holding
            .map((order) => ({
              id: order.id,
              assets: worth(order.shares),
              expiresAt: order.expiresAt,
            }))
            .sort((a, b) => a.expiresAt - b.expiresAt),
          inFlight: inFlight[position.id] ?? NOTHING_IN_FLIGHT,
        } satisfies PositionFunds,
      ];
    }),
  );
}

export interface Shortfall {
  chosen: PositionFunds;
  /** Another position whose free funds pay the whole amount on their own. */
  fits?: PositionFunds;
  /** Positions with free funds, the chosen first, when more than one has some. */
  split?: PositionFunds[];
  /** Open orders that stand in the way, and what they hold. */
  held?: { assets: bigint; orders: HoldingOrder[]; blocks: boolean };
  /** The chosen position's actions in flight: what they spend stands in the way until they
   * settle (their change comes back) or don't (all of it does). */
  inFlight?: InFlightHold;
  /** More than the token holds in all, held notes and notes in flight included. */
  over: boolean;
}

/**
 * Why `amount` (token units) doesn't fit the `chosen` position. Undefined when it does.
 * `held.blocks` when the chosen position holds the amount but open orders hold part of it, so
 * closing them would let it through.
 */
export function fundsShortfall(
  funds: readonly PositionFunds[],
  chosen: string,
  amount: bigint,
): Shortfall | undefined {
  const from = funds.find((p) => p.id === chosen);
  if (!from || amount <= 0n || amount <= freeFunds(from)) return undefined;
  const others = funds.filter((p) => p !== from);
  const fits = largestFunds(others.filter((p) => freeFunds(p) >= amount));
  const withFree = [from, ...others].filter((p) => freeFunds(p) > 0n);
  const sum = (pick: (p: PositionFunds) => bigint) =>
    funds.reduce((total, p) => total + pick(p), 0n);
  const blocks = amount <= from.total && from.held > 0n;
  // Orders matter when closing them lets the amount through: from the chosen position, or, with
  // no position fitting, because they hold what the token's free funds lack.
  const holding = blocks
    ? [from]
    : !fits && amount > sum(freeFunds) && amount <= sum((p) => p.total)
      ? funds.filter((p) => p.held > 0n)
      : [];
  const held = holding.length
    ? {
        assets: holding.reduce((total, p) => total + p.held, 0n),
        orders: holding
          .flatMap((p) => p.orders)
          .sort((a, b) => a.expiresAt - b.expiresAt),
        blocks,
      }
    : undefined;
  return {
    chosen: from,
    fits,
    split: withFree.length > 1 ? withFree : undefined,
    held,
    inFlight: from.inFlight.assets > 0n ? from.inFlight : undefined,
    over: amount > sum((p) => p.total + p.inFlight.assets),
  };
}

/** "in 3 min", "in 2 h", "in 3 days"; undefined once past. */
export function untilText(at: number, now: number): string | undefined {
  const minutes = Math.ceil((at - now) / 60_000);
  if (!(minutes > 0)) return undefined;
  if (minutes < 60) return t("in {minutes} min", { minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 48) return t("in {hours} h", { hours });
  const days = Math.round(hours / 24);
  return plural(days, "in {days} day", "in {days} days", { days });
}

export type FundsRemedy =
  | {
      kind: "use";
      label: string;
      /** The position to spend from. */
      position: string;
      /** The amount to set, in token units; the typed amount stays when absent. */
      amount?: bigint;
    }
  | { kind: "cancel"; label: string; order: string }
  /** A payment waiting for its batch, sent now on the direct route: its change is free once in. */
  | { kind: "sendNow"; label: string; id: string }
  /** Activity, where every payment waiting for its batch can be sent now. */
  | { kind: "activity"; label: string };

/** At most this many payments waiting for a batch get a Send now of their own in a form. */
const SEND_NOW_BUTTONS = 3;

/**
 * What a position's actions in flight hold, said before a proof is asked for, and what is free
 * now: "Your USDC is held by a payment waiting in a batch (5 USDC to Bob, by 5:58 PM). Its
 * change, 95 USDC, returns when the batch settles." `named` formats token units with the token.
 */
export function inFlightCopy(
  inFlight: InFlightHold,
  free: bigint,
  {
    verb,
    symbol,
    named,
  }: {
    verb: "Sell" | "Withdraw" | "Send" | "Spend";
    symbol: string;
    named: (units: bigint) => string;
  },
): string[] {
  const { actions } = inFlight;
  const count = actions.length;
  const batch = actions.every((a) => a.batch);
  const all = free <= 0n;
  const values = { symbol, amount: named(inFlight.assets), count };
  let held: string;
  if (count === 1) {
    const [action] = actions;
    const paid = action.amount ?? named(action.assets);
    // What it pays, to whom and by when, where this device saved it.
    const detail = action.to
      ? action.by
        ? t("{amount} to {to}, by {time}", {
            amount: paid,
            to: action.to,
            time: action.by,
          })
        : t("{amount} to {to}", { amount: paid, to: action.to })
      : action.by
        ? t("{amount}, by {time}", { amount: paid, time: action.by })
        : action.amount;
    const named1 = { ...values, detail: detail ?? "" };
    held = batch
      ? all
        ? detail
          ? t(
              "Your {symbol} is held by a payment waiting in a batch ({detail}).",
              named1,
            )
          : t("Your {symbol} is held by a payment waiting in a batch.", named1)
        : detail
          ? t(
              "{amount} is held by a payment waiting in a batch ({detail}).",
              named1,
            )
          : t("{amount} is held by a payment waiting in a batch.", named1)
      : all
        ? detail
          ? t(
              "Your {symbol} is held by an action that hasn’t settled yet ({detail}).",
              named1,
            )
          : t(
              "Your {symbol} is held by an action that hasn’t settled yet.",
              named1,
            )
        : detail
          ? t(
              "{amount} is held by an action that hasn’t settled yet ({detail}).",
              named1,
            )
          : t("{amount} is held by an action that hasn’t settled yet.", named1);
  } else
    held = batch
      ? all
        ? t(
            "Your {symbol} is held by {count} payments waiting in a batch.",
            values,
          )
        : t("{amount} is held by {count} payments waiting in a batch.", values)
      : all
        ? t(
            "Your {symbol} is held by {count} actions that haven’t settled yet.",
            values,
          )
        : t(
            "{amount} is held by {count} actions that haven’t settled yet.",
            values,
          );
  const change = { change: named(inFlight.change) };
  const back =
    inFlight.change <= 0n
      ? []
      : [
          count === 1
            ? batch
              ? t(
                  "Its change, {change}, returns when the batch settles.",
                  change,
                )
              : t("Its change, {change}, returns when it settles.", change)
            : t("Their change, {change}, returns when they settle.", change),
        ];
  const upTo = { amount: named(free) };
  const now = all
    ? []
    : [
        verb === "Sell"
          ? t("You can sell up to {amount} now.", upTo)
          : verb === "Send"
            ? t("You can send up to {amount} now.", upTo)
            : verb === "Withdraw"
              ? t("You can withdraw up to {amount} now.", upTo)
              : t("You can spend up to {amount} now.", upTo),
      ];
  return [held, ...back, ...now];
}

/**
 * The ways out of what actions in flight hold: Send now for each payment waiting for its batch
 * (it settles at once, for the normal fee, and its change is free), and Activity past a few.
 */
export function inFlightRemedies(
  inFlight: InFlightHold,
  { sendNow, activity }: { sendNow: boolean; activity: boolean },
): FundsRemedy[] {
  const waiting = inFlight.actions.filter((a) => a.batch);
  const remedies: FundsRemedy[] = sendNow
    ? waiting.slice(0, SEND_NOW_BUTTONS).map((a, i) => ({
        kind: "sendNow",
        id: a.id,
        label:
          waiting.length === 1
            ? t("Send the waiting payment now")
            : a.amount
              ? t("Send the {amount} payment now", { amount: a.amount })
              : t("Send waiting payment {n} now", { n: i + 1 }),
      }))
    : [];
  if (activity && waiting.length > (sendNow ? SEND_NOW_BUTTONS : 0))
    remedies.push({ kind: "activity", label: t("Open Activity") });
  return remedies;
}

/**
 * What the card says about a shortfall, and its buttons. `verb` is the card's action ("Sell", "Send",
 * "Withdraw"); `amount` formats token units as the card's balance does, and `named` with the
 * token ("100 USDC"). Nothing to say when the amount is simply more than the token holds: the
 * card's own "insufficient" covers it.
 */
export function shortfallCopy(
  shortfall: Shortfall,
  {
    symbol,
    verb,
    amount,
    named = (units) => `${amount(units)} ${symbol}`,
    now,
    cancel = true,
    sendNow = false,
    activity = false,
  }: {
    symbol: string;
    verb: "Sell" | "Withdraw" | "Send";
    amount: (units: bigint) => string;
    named?: (units: bigint) => string;
    now: number;
    /** Whether the card can open an order's cancellation. */
    cancel?: boolean;
    /** Whether the card can send a payment waiting for its batch now. */
    sendNow?: boolean;
    /** Whether the card can open Activity, to send a waiting payment now. */
    activity?: boolean;
  },
): { lines: string[]; remedies: FundsRemedy[] } {
  const { chosen, fits, split, held, inFlight } = shortfall;
  const lines: string[] = [];
  const remedies: FundsRemedy[] = [];
  const useFrom = (p: PositionFunds) => {
    const values = {
      amount: amount(freeFunds(p)),
      position: say(fundsName(p.mode)),
    };
    return verb === "Sell"
      ? t("Sell {amount} from {position}", values)
      : verb === "Send"
        ? t("Send {amount} from {position}", values)
        : t("Withdraw {amount} from {position}", values);
  };
  // The split matters unless the chosen position holds the amount and only its orders are in the way.
  const showSplit = split && (!held?.blocks || fits);
  if (showSplit) {
    const [first, second] = split;
    const values = {
      symbol,
      first: amount(freeFunds(first)),
      second: amount(freeFunds(second)),
    };
    lines.push(
      (first.mode === "idle"
        ? t("Your {symbol} is split: {first} idle, {second} in Aave.", values)
        : t(
            "Your {symbol} is split: {first} in Aave, {second} idle.",
            values,
          )) +
        (fits
          ? ""
          : " " +
            (verb === "Sell"
              ? t("Sell from one at a time.")
              : verb === "Send"
                ? t("Send from one at a time.")
                : t("Withdraw from one at a time."))),
    );
  }
  // A send says where the amount is: a request's amount is set, so the position is what changes.
  if (fits && verb === "Send" && !showSplit)
    lines.push(
      t("Your {position} position has {amount}.", {
        position: say(fundsName(fits.mode)),
        amount: named(freeFunds(fits)),
      }),
    );
  if (held) {
    const first = held.orders[0];
    const when = first && untilText(first.expiresAt, now);
    const count = held.orders.length;
    // Without the orders named (a card given only the amount held), "open orders" alone.
    const total = named(held.assets);
    lines.push(
      count === 1
        ? when
          ? t(
              "{amount} is held by an open order until it fills or expires ({when}).",
              { amount: total, when },
            )
          : t("{amount} is held by an open order until it fills or expires.", {
              amount: total,
            })
        : count > 1
          ? when
            ? plural(
                count,
                "{amount} is held by {count} open order until it fills or expires (the first {when}).",
                "{amount} is held by {count} open orders until they fill or expire (the first {when}).",
                { amount: total, count, when },
              )
            : plural(
                count,
                "{amount} is held by {count} open order until it fills or expires.",
                "{amount} is held by {count} open orders until they fill or expire.",
                { amount: total, count },
              )
          : when
            ? t(
                "{amount} is held by open orders until they fill or expire (the first {when}).",
                { amount: total, when },
              )
            : t("{amount} is held by open orders until they fill or expire.", {
                amount: total,
              }),
    );
  }
  if (inFlight) {
    lines.push(
      ...inFlightCopy(inFlight, freeFunds(chosen), { verb, symbol, named }),
    );
    remedies.push(...inFlightRemedies(inFlight, { sendNow, activity }));
  }
  if (fits)
    remedies.push({
      kind: "use",
      label:
        verb === "Sell"
          ? t("Sell from {position}", { position: say(fundsName(fits.mode)) })
          : verb === "Send"
            ? t("Switch to {position}", {
                position: say(fundsName(fits.mode)),
              })
            : t("Withdraw from {position}", {
                position: say(fundsName(fits.mode)),
              }),
      position: fits.id,
    });
  if ((held?.blocks || inFlight) && freeFunds(chosen) > 0n)
    remedies.push({
      kind: "use",
      label: showSplit
        ? useFrom(chosen)
        : verb === "Sell"
          ? t("Sell {amount} instead", { amount: amount(freeFunds(chosen)) })
          : verb === "Send"
            ? t("Send {amount} instead", { amount: amount(freeFunds(chosen)) })
            : t("Withdraw {amount} instead", {
                amount: amount(freeFunds(chosen)),
              }),
      position: chosen.id,
      amount: freeFunds(chosen),
    });
  if (showSplit && !held?.blocks)
    for (const p of [...split]
      .filter((p) => p !== fits)
      .sort((a, b) => (freeFunds(b) > freeFunds(a) ? 1 : -1)))
      remedies.push({
        kind: "use",
        label: useFrom(p),
        position: p.id,
        amount: freeFunds(p),
      });
  // The order holding the most: the one whose cancellation frees the most.
  const largest = held?.orders.reduce<HoldingOrder | undefined>(
    (best, order) => (!best || order.assets > best.assets ? order : best),
    undefined,
  );
  if (cancel && largest)
    remedies.push({
      kind: "cancel",
      label:
        held!.orders.length > 1 ? t("Cancel an order") : t("Cancel the order"),
      order: largest.id,
    });
  return { lines, remedies };
}
