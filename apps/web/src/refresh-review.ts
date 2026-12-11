import { en, t } from "../../shared/i18n/core";

/**
 * The panel before an action whose notes someone else has seen: a maker, in a private quote that
 * didn't settle, or the sender of a payment not yet claimed. Spent as they are, those notes would
 * link that quote or payment to the action, so one private step re-issues them first. The panel
 * leads with the action the person asked for, says plainly why and what it costs, and once the
 * refresh is in, the action's own review opens.
 */
export type RefreshFor = "trade" | "conversion" | "payment" | "withdrawal";

export function refreshCopy({
  what,
  action,
  note,
  fee,
  notes,
  seenBy,
}: {
  what: RefreshFor;
  /** The action's amount: "1,000 USDC". */
  action: string;
  /** What the refreshed notes hold, in the token: "1,993.94 USDC". */
  note: string;
  /** The relay fee, in the token; absent when the wallet pays the network fee in ETH. */
  fee?: string;
  notes: number;
  seenBy: "maker" | "sender";
}) {
  const one = notes === 1;
  const seen =
    seenBy === "maker"
      ? one
        ? t(
            "A maker saw your {note} note in a private quote that didn’t settle.",
            { note },
          )
        : t(
            "A maker saw your notes, {note} in all, in a private quote that didn’t settle.",
            { note },
          )
      : one
        ? t(
            "Your {note} note is a payment you haven’t claimed yet, so its sender would see you spend it.",
            { note },
          )
        : t(
            "Your notes, {note} in all, include a payment you haven’t claimed yet, so its sender would see you spend it.",
            { note },
          );
  const cost = fee
    ? one
      ? t(
          "One private step gives it a new identity: still yours, same amount, minus a {fee} fee.",
          { fee },
        )
      : t(
          "One private step gives them a new identity: still yours, same amount, minus a {fee} fee.",
          { fee },
        )
    : one
      ? t(
          "One private step gives it a new identity: still yours, same amount. Your wallet pays the network fee in ETH.",
        )
      : t(
          "One private step gives them a new identity: still yours, same amount. Your wallet pays the network fee in ETH.",
        );
  const lead = {
    trade: one
      ? en`To swap ${action}, first refresh the note it comes from.`
      : en`To swap ${action}, first refresh the notes it comes from.`,
    conversion: one
      ? en`To convert ${action}, first refresh the note it comes from.`
      : en`To convert ${action}, first refresh the notes it comes from.`,
    payment: one
      ? en`To send ${action}, first refresh the note it comes from.`
      : en`To send ${action}, first refresh the notes it comes from.`,
    withdrawal: one
      ? en`To withdraw ${action}, first refresh the note it comes from.`
      : en`To withdraw ${action}, first refresh the notes it comes from.`,
  }[what];
  const next = {
    trade: t("Next: review your trade of {amount}.", { amount: action }),
    conversion: t("Next: review your conversion of {amount}.", {
      amount: action,
    }),
    payment: t("Next: review your payment of {amount}.", { amount: action }),
    withdrawal: t("Next: review your withdrawal of {amount}.", {
      amount: action,
    }),
  }[what];
  const review = {
    trade: en("Review your trade"),
    conversion: en("Review your conversion"),
    payment: en("Review your payment"),
    withdrawal: en("Review your withdrawal"),
  }[what];
  return {
    title: one ? en("Refresh your note first") : en("Refresh your notes first"),
    confirm: one ? en("Refresh note") : en("Refresh notes"),
    lead,
    note: `${seen} ${cost} ${next}`,
    terms: [
      { label: one ? en("Note") : en("Notes"), value: note },
      fee
        ? { label: en("Relay fee"), value: fee }
        : { label: en("Network gas"), value: en("Paid in ETH") },
      { label: en("Next"), value: review },
    ],
  };
}
