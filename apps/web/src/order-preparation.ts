import { en, say } from "../../shared/i18n/core";
import { formatSwapAmount } from "./swap-amount";
import type { AmountRounding } from "./token-amount";

/**
 * An order hands over whole notes and gets the change back only when it closes
 * (`order-notes.ts`). When its notes are worth more than the order, the app
 * splits them first: one more private proof, run before the order's own. To the
 * person it stays one action: one fee line, one proof progress, and a quiet
 * "This needs 2 private proofs" whose tooltip says why. Where the note may be
 * held whole instead (it is not one a maker saw), the review offers that too:
 * one proof, with the rest of the note held until the order closes.
 *
 * When the split can't happen, the order holds the whole note, and the review
 * says so in plain words: how much it holds, what comes back, and what would
 * avoid it.
 */
export type HoldReason =
  /** No relayer on this deployment and no wallet to pay the network fee. */
  | "no-payer"
  /** The relayer couldn't be reached, and no wallet is connected to pay the network fee. */
  | "offline"
  /** No relayer, and the connected wallet holds no ETH for the network fee. */
  | "no-gas"
  /** The relayer did not quote the split. */
  | "relayer"
  /** The balance can't cover the order and the split's fee together. */
  | "fee"
  /** The split would spend at least the amount it would free. */
  | "split-cost";

export interface ReviewTerm {
  label: string;
  value: string;
}

/** One way to place the order, as the review offers it. */
export interface OrderWay {
  id: "split" | "hold";
  label: string;
  detail: string;
  proofs: 1 | 2;
  /** Rows for the order's terms. */
  terms: ReviewTerm[];
  /** The network cost row. */
  network: ReviewTerm;
  /**
   * The relayer's fee for splitting the note first, in the sold token's units: paid from the
   * sold token on top of the order, and shown as the order's Relayer fee.
   */
  relayFee?: bigint;
  /** A plain sentence for the review, when this way holds more than the order. */
  note?: string;
  proofNote?: { text: string; tip: string };
}

export interface OrderPreparation {
  /** Private proofs the order runs: two when its note is split first. */
  proofs: 1 | 2;
  /** Rows for the order's terms. */
  terms: ReviewTerm[];
  /** The network cost row: who pays the split's gas and the order's. */
  network: ReviewTerm;
  /** The relayer's fee for the split, in the sold token's units, when a relayer splits it. */
  relayFee?: bigint;
  /** A plain sentence for the review when the order holds more than its amount. */
  note?: string;
  /** Said quietly beside the terms when the order needs two proofs, with why in a tooltip. */
  proofNote?: { text: string; tip: string };
  /** The ways to place it, split first by default, when holding the whole note is allowed. */
  ways?: [OrderWay, OrderWay];
}

/** Why an order split first needs a second proof: the tooltip beside "2 private proofs". */
export const TWO_PROOFS_TIP = en(
  "The order spends whole notes, so the app first splits yours to hold only what the order needs. That split is a private proof of its own, run just before the order’s.",
);

const SOLVER_GAS: ReviewTerm = {
  label: en("Network gas"),
  value: en("Paid by the solver"),
};

export function orderPreparation({
  market,
  symbol,
  decimals,
  amount,
  funds,
  split,
  hold,
}: {
  /** A swap (market order); otherwise a limit order. */
  market: boolean;
  symbol: string;
  decimals: number;
  /** The order's amount, in the sold token's units. */
  amount: bigint;
  /** Limits shown in token units, converted after deducting reserved shares and any split fee. */
  funds?: {
    held: bigint;
    afterHold: bigint;
    splitHeld: bigint;
    afterSplit?: bigint;
  };
  /**
   * The note is split first. `fee` is the relayer's, in the sold token; a wallet pays gas
   * instead. `held` is what the order would hold without the split, offered as the one-proof
   * way; absent for a note a maker saw, which is always split.
   */
  split?: { fee?: bigint; held?: bigint };
  /** The split can't happen: the order holds `held` (in token units) until it closes. */
  hold?: { held: bigint; reason: HoldReason };
}): OrderPreparation {
  // What the order holds and returns, to the nearest; what stays spendable, down.
  const text = (value: bigint, rounding: AmountRounding = "nearest") =>
    `${formatSwapAmount(value, decimals, symbol, rounding)} ${symbol}`;
  const balanceTerms = (reserved: string, spendable?: bigint) => [
    { label: en("Held until it closes"), value: reserved },
    ...(spendable === undefined
      ? []
      : [{ label: en("Still spendable"), value: text(spendable, "down") }]),
  ];
  const held = (whole: bigint) => {
    const returning = whole - amount;
    return {
      terms: balanceTerms(
        en`${text(whole)} · ${text(returning)} returns after`,
        funds?.afterHold,
      ),
      sentence: market
        ? en`This swap holds ${text(whole)} of your balance until it fills, expires or is cancelled, and ${text(returning)} of it comes back then.`
        : en`This limit order holds ${text(whole)} of your balance until it fills, expires or is cancelled, and ${text(returning)} of it comes back then.`,
      returning,
    };
  };
  if (split) {
    // The order's own gas is the solver's. The split's is the relayer's, inside its fee (the
    // order's Relayer fee, in the sold token), or the wallet's in ETH.
    const network: ReviewTerm =
      split.fee !== undefined
        ? {
            label: en("Network gas"),
            value: en("Paid by the relayer and the solver"),
          }
        : {
            label: en("Network gas"),
            value: en("Gas paid in ETH by your wallet"),
          };
    const relayFee = split.fee;
    const proofNote = {
      text: en("This needs 2 private proofs"),
      tip: TWO_PROOFS_TIP,
    };
    const terms = funds
      ? balanceTerms(text(funds.splitHeld), funds.afterSplit)
      : [];
    const first: OrderWay = {
      id: "split",
      label: en("Split first (2 proofs)"),
      detail: en`Recommended. Only ${text(amount)} is held while the order is open.`,
      proofs: 2,
      terms,
      network,
      relayFee,
      proofNote,
    };
    const whole =
      split.held !== undefined && split.held > amount
        ? held(split.held)
        : undefined;
    return {
      proofs: 2,
      terms,
      network,
      relayFee,
      proofNote,
      ways: whole && [
        first,
        {
          id: "hold",
          label: en`Hold the whole ${text(split.held!)} until it closes (1 proof)`,
          detail: en`${formatSwapAmount(whole.returning, decimals, symbol, "nearest")} comes back when it fills, expires or is cancelled.`,
          proofs: 1,
          terms: whole.terms,
          network: SOLVER_GAS,
          note: whole.sentence,
        },
      ],
    };
  }
  if (!hold || hold.held <= amount)
    return {
      proofs: 1,
      terms: funds ? balanceTerms(text(funds.held), funds.afterHold) : [],
      network: SOLVER_GAS,
    };
  const remedy = {
    "no-payer": en`To hold only ${text(amount)}, connect a wallet to pay a small network fee first.`,
    offline: en`The relayer couldn’t be reached. To hold only ${text(amount)}, connect a wallet to pay a small network fee, or wait until the relayer is back online.`,
    "no-gas": en`To hold only ${text(amount)}, add a little ETH to your wallet for the network fee.`,
    relayer: en`The relayer couldn’t prepare your balance just now. Try again in a minute to hold only ${text(amount)}.`,
    "split-cost": en(
      "The split fee would use all the funds the split would free, or more.",
    ),
    fee: en`Holding only ${text(amount)} needs a fee your balance can’t cover. A slightly smaller amount avoids it.`,
  }[hold.reason];
  const whole = held(hold.held);
  return {
    proofs: 1,
    terms: whole.terms,
    network: SOLVER_GAS,
    note: `${say(whole.sentence)} ${say(remedy)}`,
  };
}
