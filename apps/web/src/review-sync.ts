import { untilAborted } from "./until-aborted";

/** The optional batch quote starts alongside the direct quote. Once the
 * direct fee is validated, allow only a short extra wait for the comparison.
 * A late result cannot change the review or the chosen settlement method. */
export function optionalBatchQuote<T>(quote: Promise<T>) {
  return untilAborted(quote, AbortSignal.timeout(900)).catch(() => undefined);
}

/**
 * When an order's review waits for the account to sync.
 *
 * Everything an order's review shows comes from the ticket (the amount, the quote, the expiry) or
 * from reads made as it opens (the share price, the protocol fee). Only which notes pay for the
 * order comes from the account's sync, and the app syncs on its own: after each action, every
 * minute while the page is in view, and whenever the account opens. So when the last sync is
 * recent, the review opens at once from it, and the account syncs again just after, beside the
 * review: if that sync changes which notes the order would spend, the review is prepared again,
 * and confirming waits for it (`run` waits for a sync in progress). The wallet then syncs once more
 * itself before it proves (`PositionWallet.placeIntent` runs in `exclusive`, which syncs first), so
 * no proof is ever built on stale notes, nullifiers or Merkle roots: this only moves the sync off
 * the path to the review.
 */

/** A sync this recent is the review's: the background loop syncs every 60 s while in view. */
export const REVIEW_SYNC_FRESH_MS = 75_000;
/** A sync this recent (one the review just waited for) needs no second one beside the review. */
export const REVIEW_SYNC_REUSE_MS = 5_000;

/**
 * - `before`: sync, then review (no recent sync, or a review that is not an order's).
 * - `beside`: review now from the last sync, and sync again beside the review.
 * - `reuse`: review now; the sync it would wait for has just finished.
 */
export type ReviewSync = "before" | "beside" | "reuse";

export function reviewSyncPlan({
  syncedAt,
  now,
  order,
}: {
  /** When this wallet's last sync finished (ms), if it has synced. */
  syncedAt?: number;
  now: number;
  /** The review is an order's (a swap, a limit order or a maker's quote). */
  order: boolean;
}): ReviewSync {
  if (!order || syncedAt === undefined || !(syncedAt > 0)) return "before";
  const age = now - syncedAt;
  if (!(age >= 0) || age >= REVIEW_SYNC_FRESH_MS) return "before";
  return age < REVIEW_SYNC_REUSE_MS ? "reuse" : "beside";
}

/**
 * What an order's review read from the synced notes, as one text: the balance it checked and the
 * notes it chose. Two equal signatures mean the review would be prepared the same way.
 */
export function notesSignature(read: {
  available: bigint;
  plan?: {
    leaves?: readonly bigint[];
    held: bigint;
    resplit?: boolean;
    route?: string;
  };
}) {
  return JSON.stringify([
    read.available.toString(),
    read.plan
      ? [
          (read.plan.leaves ?? []).map(String),
          read.plan.held.toString(),
          read.plan.resplit === true,
          read.plan.route,
        ]
      : null,
  ]);
}
