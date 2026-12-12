/**
 * Payments that come in by themselves: a direct payment someone sent to one of the account's
 * addresses (final on arrival), or a reclaimable one waiting for its claim. A sync finds them;
 * each is announced once, keyed by its note's commitment. The commitments announced are kept in
 * the account's encrypted state (`announcedPayments`), so a reload, a re-sync or the tab that
 * takes the account over never repeats one. The first time an account keeps that record,
 * everything it already holds counts as seen. Nothing here reads or sends anything.
 */
import { plural, t } from "../../shared/i18n/core";
import type { AccountVault, TokenSymbol } from "./types";

export interface ArrivedPayment {
  /** The note's commitment, in decimal: what it is announced once by. A later note with the same
   * commitment (two equal payments to one request) adds its leaf: `commitment@leaf`. */
  commitment: string;
  symbol: TokenSymbol;
  /** What it is worth, as shown: "100 USDC". */
  amount: string;
  /** Reclaimable: it waits in Transfers for its claim. A direct payment is final. */
  refundable: boolean;
  /** The receive address it arrived at; 0 is the main address. */
  address: number;
  /** That address's name, for an address other than the main one. */
  label?: string;
}

/**
 * What each note is announced once by: its commitment, or for a later note with the same
 * commitment (two equal payments to one request), `commitment@leaf`.
 */
export function arrivalKeys(
  notes: readonly { commitment: string; index: number }[],
): string[] {
  const first = new Map<string, number>();
  for (const n of notes)
    first.set(
      n.commitment,
      Math.min(first.get(n.commitment) ?? n.index, n.index),
    );
  return notes.map((n) =>
    first.get(n.commitment) === n.index
      ? n.commitment
      : `${n.commitment}@${n.index}`,
  );
}

/** A received row of the history names its note: a payment, a move, a claimed link. */
const RECEIVED_ROW = /^(arrival|move|claim):(\d+)(?:@\d+)?$/;
/** Money the owner brought in itself: a move between its addresses, a link it claimed. */
const COLLECTED_ROW = /^(move|claim):(\d+)$/;

/** The record, or none yet (an account from before it, or a restore to a new device). */
function record(vault: Pick<AccountVault, "announcedPayments">) {
  const value = vault.announcedPayments as unknown;
  return Array.isArray(value) && value.every((item) => typeof item === "string")
    ? (value as string[])
    : undefined;
}

/**
 * Which of `arrived` are new: not announced before and not the account's own money (`sent`, and
 * the moves and claimed links its history names). They are added to the account's record, as are
 * the passed-over ones. With no record yet, every payment held now and every one the history
 * names is marked seen, and none is new. `changed` says the record needs saving.
 */
export function newPayments(
  vault: Pick<AccountVault, "announcedPayments" | "activity">,
  arrived: readonly ArrivedPayment[],
  sent: ReadonlySet<string> = new Set(),
): { fresh: ArrivedPayment[]; changed: boolean } {
  const saved = record(vault);
  if (!saved) {
    const seen = new Set(arrived.map((payment) => payment.commitment));
    for (const item of vault.activity) {
      const row = RECEIVED_ROW.exec(item.id);
      if (row) seen.add(row[2]);
    }
    vault.announcedPayments = [...seen];
    return { fresh: [], changed: true };
  }
  const seen = new Set(saved);
  const collected = new Set<string>();
  for (const item of vault.activity) {
    const row = COLLECTED_ROW.exec(item.id);
    if (row) collected.add(row[2]);
  }
  const added: string[] = [];
  const fresh: ArrivedPayment[] = [];
  for (const payment of arrived) {
    if (seen.has(payment.commitment)) continue;
    seen.add(payment.commitment);
    added.push(payment.commitment);
    if (!sent.has(payment.commitment) && !collected.has(payment.commitment))
      fresh.push(payment);
  }
  if (added.length) vault.announcedPayments = [...saved, ...added];
  return { fresh, changed: added.length > 0 };
}

/**
 * Payments the owner collected itself (a payment file or link it imported): it already heard and
 * saw them arrive, so a sync never announces them. Before the first record, nothing to do: it
 * marks them seen then.
 */
export function markPaymentsSeen(
  vault: Pick<AccountVault, "announcedPayments">,
  commitments: readonly (string | bigint)[],
) {
  const saved = record(vault);
  if (!saved) return false;
  const known = new Set(saved);
  const added = commitments.map(String).filter((c) => !known.has(c));
  if (!added.length) return false;
  vault.announcedPayments = [...saved, ...new Set(added)];
  return true;
}

/** Forget one marked by `markPaymentsSeen` whose import then failed. */
export function unmarkPaymentSeen(
  vault: Pick<AccountVault, "announcedPayments">,
  commitment: string | bigint,
) {
  const saved = record(vault);
  if (saved?.includes(String(commitment)))
    vault.announcedPayments = saved.filter((c) => c !== String(commitment));
}

/** Two copies of an account: whatever either announced stays announced. */
export function mergeAnnouncedPayments(
  current: readonly string[] | undefined,
  restored: readonly string[] | undefined,
) {
  const a = record({ announcedPayments: current as string[] });
  const b = record({ announcedPayments: restored as string[] });
  if (!a && !b) return undefined;
  return [...new Set([...(a ?? []), ...(b ?? [])])];
}

/** "Payment received: 100 USDC", or "3 payments received" for several at once. */
export function paymentsTitle(payments: readonly ArrivedPayment[]) {
  return payments.length === 1
    ? t("Payment received: {amount}", { amount: payments[0].amount })
    : plural(payments.length, "# payment received", "# payments received");
}

/** What the payments are and where they are now: a line under the title. */
export function paymentsDetail(payments: readonly ArrivedPayment[]) {
  if (payments.length === 1) {
    const [payment] = payments;
    const where = payment.label
      ? " " + t("At your address “{label}”.", { label: payment.label })
      : "";
    return (
      (payment.refundable
        ? t("Claim it in Transfers to add it to your balance.")
        : t("It’s in your balance. It’s final: nothing to claim.")) + where
    );
  }
  const shown = payments.slice(0, 3).map((payment) => payment.amount);
  const more = payments.length - shown.length;
  const list = more
    ? plural(more, "{list} and # more", "{list} and # more", {
        list: shown.join(", "),
      })
    : t("{list} and {last}", {
        list: shown.slice(0, -1).join(", "),
        last: shown.at(-1)!,
      });
  const claim = payments.filter((payment) => payment.refundable).length;
  return claim
    ? claim === payments.length
      ? t("{list}. Claim them in Transfers.", { list })
      : plural(
          claim,
          "{list}. Claim the reclaimable one in Transfers.",
          "{list}. Claim the reclaimable ones in Transfers.",
          { list },
        )
    : t("{list}. In your balance now.", { list });
}
