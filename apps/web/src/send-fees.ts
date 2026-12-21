import { en } from "../../shared/i18n/core";
import type { ActionReviewDetails } from "./components/FundsReview";
import type { AmountRounding } from "./token-amount";

type Term = ActionReviewDetails["terms"][number];

/**
 * A payment, to an address or as a link, arrives whole: its fees come out of the sender's balance, on top of it.
 * - The send's own relay fee is a separate fee note (`PositionWallet.transfer` and `directSend`
 *   debit the amount plus the fee; the payment note carries the amount).
 * - A reclaimable payment or a link is final only once its recipient claims it: their app proves a one-note
 *   settlement on their device, and a relayer submits it for a fee taken from the payment
 *   (note-refresh.ts quotes it then, as `settle` with one note). So the payment carries its claim
 *   fee too. The claim is priced when it happens, at that day's gas: the sender pays today's claim
 *   quote, the root commit of an early claim included, plus this margin, in basis points (12000 is 20% more). What the claim doesn't use stays
 *   with the recipient; a claim that costs more takes the rest from the payment.
 * A direct payment needs nothing from its recipient, so it has no claim fee.
 */
export const CLAIM_FEE_MARGIN_BPS = 12_000n;

/** How long a review waits for the claim quote once the sync is done. */
export const CLAIM_QUOTE_WAIT_MS = 10_000;

/** What a payment carries for its claim: today's claim quote plus the margin, rounded up. */
export function fundedClaimFee(quoted: bigint) {
  if (quoted <= 0n) return 0n;
  return (quoted * CLAIM_FEE_MARGIN_BPS + 9_999n) / 10_000n;
}

/** An amount this close to the whole balance (in basis points of it) is the whole balance: a form's
 * Max, as the form rounded it. */
export const WHOLE_BALANCE_BPS = 1n;

/**
 * What a payment of `requested` shares carries, with its fees on top. When they don't fit, the
 * whole balance (Max) pays what is left after the fees; any other amount is refused with the most
 * that can be sent.
 */
export function paymentPlan({
  requested,
  available,
  relayFee = 0n,
  claimFee = 0n,
}: {
  requested: bigint;
  available: bigint;
  /** The send's relay fee; none when the wallet submits. */
  relayFee?: bigint;
  /** What the payment carries for its claim (`fundedClaimFee`); none for a direct payment. */
  claimFee?: bigint;
}):
  | {
      /** What the recipient gets. */
      shares: bigint;
      /** What the payment note carries: `shares` plus the claim fee. */
      carried: bigint;
      /** What leaves the sender's balance. */
      debit: bigint;
      /** The whole balance, less the fees. */
      whole: boolean;
    }
  | { max: bigint } {
  const fees = relayFee + claimFee;
  const fits = (shares: bigint, whole: boolean) => ({
    shares,
    carried: shares + claimFee,
    debit: shares + fees,
    whole,
  });
  if (requested + fees <= available) return fits(requested, false);
  const max = available - fees;
  if (
    max > 0n &&
    requested * 10_000n >= available * (10_000n - WHOLE_BALANCE_BPS)
  )
    return fits(max, true);
  return { max: max > 0n ? max : 0n };
}

/** The quiet line under a reclaimable payment's terms: its claim fee is an estimate. */
export const CLAIM_FEE_NOTE = {
  text: en(
    "Their claim fee is today’s quote plus 20%. Any left over is theirs.",
  ),
  tip: en(
    "They claim it later, at that day’s gas price. If it costs more than this, the rest comes out of the payment.",
  ),
} as const;

/**
 * A payment's terms: what they receive, the fees on top, and the total the sender pays. Values are
 * in the review's own unit (the asset, or position shares). `relayFee` is undefined when the wallet
 * submits and pays gas; `claimFee` is undefined for a direct payment and null when it couldn't be
 * quoted, so the claim will take it from the payment.
 */
export function paymentTerms({
  receive,
  relayFee,
  claimFee,
  format,
}: {
  receive: bigint;
  relayFee?: bigint;
  claimFee?: bigint | null;
  /** Shown down; what is paid (the fees and the total) is asked for "up". */
  format: (value: bigint, rounding: AmountRounding) => string;
}): Term[] {
  const fees = (relayFee ?? 0n) + (claimFee ?? 0n);
  return [
    {
      label: en("They receive"),
      value: format(receive, "nearest"),
      emphasis: true,
    },
    relayFee === undefined
      ? { label: en("Network gas"), value: en("Paid in ETH") }
      : { label: en("Relay fee"), value: format(relayFee, "up") },
    ...(claimFee === undefined
      ? []
      : [
          {
            label: en("Their claim fee"),
            value:
              claimFee === null
                ? en("Not quoted · comes out of the payment")
                : format(claimFee, "up"),
          },
        ]),
    ...(relayFee === undefined && !claimFee
      ? []
      : [
          {
            label: en("Total"),
            value: format(receive + fees, "up"),
            emphasis: true,
          },
        ]),
  ];
}
