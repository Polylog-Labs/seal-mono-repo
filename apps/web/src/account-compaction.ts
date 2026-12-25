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
 * Only a device vault that runs out of room leaves out more (storage.ts): records of payments
 * others made to the account (`receivedLeaveOrder`), as few as bring it back under its headroom.
 */
import {
  compactInFlight,
  isFinalInFlight,
  type InFlightRecord,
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
 * The records of payments others made to the account (`notes` from memos and payment files, and
 * `announced`), by commitment, in the order a saved vault that runs out of room leaves them out:
 * as `order` names them (`PositionWallet.leaveOutOrder`, which names none that an order or an
 * action in flight holds). Without it: announced payments, then reclaimable ones, then direct
 * ones, each the fewest shares first, and none an action in flight spends.
 */
export function receivedLeaveOrder(
  state: PositionWalletState,
  order?: readonly string[],
): string[] {
  const held = new Set([
    ...state.notes
      .filter((note) => RECEIVED.includes(note.source))
      .map((note) => lower(note.cm)),
    ...state.announced.map((payment) => lower(payment.cm)),
  ]);
  const ranked = order
    ? order.map(lower)
    : (() => {
        const busy = new Set(
          state.inFlight
            .filter((record) => !isFinalInFlight(record.state))
            .flatMap((record) => record.notes.map(lower)),
        );
        const rank = (
          kind: number,
          record: { cm: string; shares: string },
        ) => ({
          kind,
          cm: lower(record.cm),
          shares: BigInt(record.shares),
        });
        return [
          ...state.announced.map((payment) => rank(0, payment)),
          ...state.notes
            .filter((note) => note.source === "received")
            .map((note) => rank(1, note)),
          ...state.notes
            .filter((note) => note.source === "direct")
            .map((note) => rank(2, note)),
        ]
          .filter((record) => !busy.has(record.cm))
          .sort(
            (a, b) =>
              a.kind - b.kind ||
              (a.shares < b.shares ? -1 : a.shares > b.shares ? 1 : 0),
          )
          .map((record) => record.cm);
      })();
  const out = new Set<string>();
  for (const cm of ranked) if (held.has(cm)) out.add(cm);
  return [...out];
}

/** `state` without the records `receivedLeaveOrder` lists for `commitments`; `state` is left as it is. */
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
