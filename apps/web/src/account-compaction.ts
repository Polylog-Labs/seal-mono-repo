/**
 * What a saved copy of a pool's state leaves out: records that are final and that nothing reads
 * again to recover, refund or reclaim funds. Without this the account only grows, until the relayer
 * backup no longer fits and then the device vault no longer saves (MAX_ACCOUNT_BYTES), not even
 * the cancellation of an order.
 *
 * - An action in flight that ended more than `compactInFlight`'s 30 days ago (its notes and
 *   payments are on chain or released by then). Two kinds stay: the claim or reclaim of a payment
 *   this account sent, which says that payment came back, and the spend of an order's note whose
 *   order doesn't say yet that it was cancelled. The order takes the transaction instead when the
 *   record names it.
 * - The memo of a payment that landed (`tx`): its recipient's copy is in the memo store, and a
 *   payment file opens without one.
 * - An RFQ precommitment a day past its hold (`until`). A leg proved for it saved its note then,
 *   so the precommitment is never read again; a quote that names it later is refused.
 *
 * Nothing else goes: notes, direct requests, the sent records (a reclaimable payment keeps its
 * opening until it is reclaimed or claimed), orders, RFQ legs and announced payments. A merge with
 * an older copy brings a left-out record back, and the next save leaves it out again.
 *
 * Only a device vault that runs out of room leaves out more (storage.ts `roomyVault`): records of
 * payments others made to the account that are collected or taken back, then unspent ones too small
 * to collect (`leaveOutOrder`), as few as bring it back under its headroom.
 */
import {
  compactInFlight,
  isFinalInFlight,
  type InFlightRecord,
  type LeaveOutRecord,
  type PositionWalletState,
  type StoredNote,
} from "@seal-pool/sdk/stark";

/** How long past its hold (`until`, chain seconds) an RFQ precommitment is kept. */
export const RFQ_REQUEST_GRACE_SECONDS = 86_400;

const lower = (text: string) => text.toLowerCase();

/** `state` as a saved copy keeps it at `now` (milliseconds); `state` is left as it is. */
export function compactPoolState(
  state: PositionWalletState,
  now = Date.now(),
): PositionWalletState {
  const sent = new Set(state.sent.map((s) => lower(s.cm)));
  const recent = new Set(compactInFlight(state.inFlight, now));
  const intents = state.intents.map((intent) => ({ ...intent }));
  const keep = (record: InFlightRecord) => {
    if (recent.has(record)) return true;
    if (record.state !== "mined") return false;
    if (
      (record.operation === "claim" || record.operation === "reclaim") &&
      record.notes.some((cm) => sent.has(lower(cm)))
    )
      return true;
    const spends = new Set(record.nullifiers.map(lower));
    const orders = intents.filter(
      (intent) =>
        (intent.cancelled === undefined || intent.cancelled === "pending") &&
        intent.nullifiers.some((nf) => spends.has(lower(nf))),
    );
    if (!orders.length) return false;
    if (!record.transactionHash) return true;
    for (const order of orders) order.cancelled = lower(record.transactionHash);
    return false;
  };
  const seconds = Math.floor(now / 1000);
  return {
    ...state,
    intents,
    inFlight: state.inFlight.filter(keep),
    sent: state.sent.map((payment) => {
      if (payment.tx === undefined || payment.memo === undefined)
        return payment;
      const { memo: _delivered, ...landed } = payment;
      return landed;
    }),
    requests: state.requests.filter(
      (request) =>
        request.purpose !== "rfq" ||
        request.until === undefined ||
        request.until + RFQ_REQUEST_GRACE_SECONDS >= seconds,
    ),
  };
}

/** Notes that payments others made bring: from their memos or payment files. */
const RECEIVED: readonly StoredNote["source"][] = ["received", "direct"];

/**
 * The records of payments others made to the account that a saved vault short of room may leave
 * out, in the order it leaves them out (storage.ts `roomyVault`): first those a confirmed log spent
 * at every leaf (collected, or taken back by their payer), then unspent ones whose every unspent
 * leaf the app has classed as too small to collect (`schedule`'s `manual: "small"`, worth less
 * than 25 claim fees). No other unspent payment is ever listed. `records` is the wallet's account
 * of them (`PositionWallet.leaveOut`); without it nothing is proven, so nothing is listed. Nor is a
 * record that `state`'s orders, RFQ legs or actions in flight name, whatever `records` says: the
 * vault being saved can be older than the wallet that listed them.
 */
export function leaveOutOrder(
  state: PositionWalletState,
  schedule: Readonly<Record<string, { manual?: string }>> | undefined,
  records: readonly LeaveOutRecord[] | undefined,
): LeaveOutRecord[] {
  if (!records?.length) return [];
  const saved = new Set(
    state.notes
      .filter((note) => RECEIVED.includes(note.source))
      .map((note) => lower(note.cm)),
  );
  const busy = new Set(
    [
      ...state.inFlight
        .filter((record) => !isFinalInFlight(record.state))
        .flatMap((record) => [...record.notes, ...record.nullifiers]),
      ...state.intents.flatMap((intent) => intent.nullifiers),
      ...(state.legs ?? []).flatMap((leg) => leg.nullifiers),
    ].map(lower),
  );
  const free = records.filter(
    (record) =>
      saved.has(lower(record.cm)) &&
      !busy.has(lower(record.cm)) &&
      !record.nullifiers.some((nf) => busy.has(lower(nf))),
  );
  const small = (nf: string) => schedule?.[lower(nf)]?.manual === "small";
  const out = new Map<string, LeaveOutRecord>();
  for (const record of free)
    if (!record.unspent.length) out.set(lower(record.cm), record);
  for (const record of free)
    if (
      record.unspent.length &&
      record.unspent.every(small) &&
      !out.has(lower(record.cm))
    )
      out.set(lower(record.cm), record);
  return [...out.values()];
}

/**
 * `state` without the records of payments others made for `commitments` (`notes` and
 * `announced`); `state` is left as it is.
 */
export function withoutReceived(
  state: PositionWalletState,
  commitments: ReadonlySet<string>,
): PositionWalletState {
  if (!commitments.size) return state;
  return {
    ...state,
    notes: state.notes.filter(
      (note) =>
        !RECEIVED.includes(note.source) || !commitments.has(lower(note.cm)),
    ),
    announced: state.announced.filter(
      (payment) => !commitments.has(lower(payment.cm)),
    ),
  };
}
