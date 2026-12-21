/**
 * Incoming memos through a store's feed (`MemoStore.feed`, `GET /memos/feed`): every backed memo,
 * 500 a request, in the order the store indexed their events, instead of one request a memo.
 *
 * The feed's sequences are the store's own. Where a sequence meets a block is public (every reader
 * sees the same feed), so it is kept per store, and by `MemoStore.feedPoints` between page loads:
 * a reader that resumes at a block starts at the last known sequence before it, and otherwise finds
 * one in about log2(memos) one-memo reads. A memo indexed out of order (sent to the store after its
 * event) can sit before that point; the wallet then asks for it by hash, as it does for every memo
 * the feed lacks, so starting late costs a request but never a payment.
 */
import { memoHash } from "./memo.js";
import {
  MEMO_FEED_PAGE,
  RateLimitedError,
  RelayerError,
  type MemoFeedPage,
  type MemoStore,
} from "./relay.js";

/** What one read of a feed gave. */
export interface FeedRead {
  /** The wanted memos the feed holds, by hash. */
  memos: Map<string, string>;
  /** Read to the newest memo: every memo backed when it was read is in `memos` or not wanted. */
  complete: boolean;
  /**
   * The newest block a read memo's log is in. Before it the feed was read in full, except for
   * memos indexed out of order; at and after it, when not `complete`, nothing is known.
   */
  through: number;
  /**
   * The store has no feed, or it failed: every wanted memo not in `memos` is read by hash. Not
   * set for a 429, after which the logs past what the feed gave wait for a later read.
   */
  unavailable?: true;
}

/** Sequence points `[after, block]`: memos after sequence `after` are of block `block` or later. */
type Point = [number, number];

interface FeedState {
  points: Point[];
  loaded: boolean;
  /** No feed read before this time (milliseconds), after a 429. */
  retryAt: number;
  /** Memos are read by hash until this time (milliseconds), after the feed failed. */
  failedUntil: number;
  /** The store answered that it has no feed. */
  unsupported: boolean;
}

/** Points kept per store. */
const MAX_POINTS = 512;
/** The wait after a 429 that names none. */
const RETRY_SECONDS = 30;
/** How long memos are read by hash after the feed failed otherwise. */
const FAILED_SECONDS = 300;

const states = new WeakMap<MemoStore, FeedState>();

function stateOf(store: MemoStore): FeedState {
  let state = states.get(store);
  if (!state) {
    state = {
      points: [],
      loaded: false,
      retryAt: 0,
      failedUntil: 0,
      unsupported: false,
    };
    states.set(store, state);
  }
  if (!state.loaded) {
    state.loaded = true;
    try {
      for (const point of store.feedPoints?.load() ?? [])
        if (
          Array.isArray(point) &&
          point.length === 2 &&
          point.every((x) => Number.isSafeInteger(x) && x >= 0)
        )
          note(state, point[0], point[1]);
    } catch {
      // Points only save requests: start without them.
    }
  }
  return state;
}

function note(state: FeedState, after: number, block: number) {
  const points = state.points;
  const at = points.findIndex(([a]) => a >= after);
  if (at >= 0 && points[at][0] === after) points[at] = [after, block];
  else if (at < 0) points.push([after, block]);
  else points.splice(at, 0, [after, block]);
  if (points.length > MAX_POINTS)
    // Every other point, keeping the newest.
    state.points = points.filter((_, i) => i % 2 === (points.length - 1) % 2);
}

/**
 * A sequence to read from so that the memos of `block` and later follow it, and the page after it
 * when finding it read that page already.
 */
async function locate(
  store: MemoStore & Required<Pick<MemoStore, "feed">>,
  state: FeedState,
  block: number,
): Promise<{ after: number; page?: MemoFeedPage }> {
  let best: number | undefined;
  for (const [after, at] of state.points)
    if (at < block && (best === undefined || after > best)) best = after;
  if (best !== undefined) return { after: best };
  // The first page: all of a short feed, or where a restore from the deployment starts.
  const page = await store.feed(0, MEMO_FEED_PAGE);
  const first = page.entries[0];
  if (first) note(state, 0, first.block);
  const last = page.entries.at(-1);
  if (!first || !last || !page.hasMore || last.block >= block)
    return { after: 0, page };
  const probe = async (after: number) => {
    const one = (await store.feed(after, 1)).entries[0];
    if (one) note(state, after, one.block);
    return one;
  };
  let lo = page.next;
  let hi = page.head;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    const first = await probe(mid);
    if (first && first.block < block) lo = mid;
    else hi = mid;
  }
  return { after: lo };
}

/**
 * The `wanted` memos (by hash) a store's feed holds, read from about `fromBlock` to the feed's
 * newest memo. A 429 ends the read with what it has, and no read starts again before the wait the
 * store named.
 */
export async function readMemoFeed(
  store: MemoStore,
  wanted: ReadonlySet<string>,
  fromBlock: number,
  now = Date.now(),
): Promise<FeedRead> {
  const memos = new Map<string, string>();
  const feed = store.feed?.bind(store);
  const state = stateOf(store);
  if (!feed || state.unsupported || now < state.failedUntil)
    return { memos, complete: false, through: -1, unavailable: true };
  if (now < state.retryAt) return { memos, complete: false, through: -1 };
  const reader = { feed } as MemoStore & Required<Pick<MemoStore, "feed">>;
  let through = -1;
  let complete = false;
  try {
    let { after, page: read } = await locate(reader, state, fromBlock);
    for (let restarted = false; ; ) {
      const page = read ?? (await feed(after, MEMO_FEED_PAGE));
      read = undefined;
      if (page.head < after && !restarted) {
        // The store's feed started again (a new database): its old points are wrong.
        restarted = true;
        state.points = [];
        ({ after, page: read } = await locate(reader, state, fromBlock));
        continue;
      }
      if (page.entries.length) note(state, after, page.entries[0].block);
      for (const entry of page.entries) {
        through = Math.max(through, entry.block);
        const hash = entry.memoHash.toLowerCase();
        // Another store's feed may not check its bytes: a memo is only ever the one its hash binds.
        if (entry.memo && wanted.has(hash) && memoHash(entry.memo) === hash)
          memos.set(hash, entry.memo);
      }
      if (!page.hasMore) {
        complete = true;
        if (through >= 0) note(state, page.next, through);
        break;
      }
      if (page.next <= after) throw new Error("The memo feed did not advance");
      after = page.next;
    }
  } catch (error) {
    if (error instanceof RateLimitedError)
      state.retryAt = now + 1000 * (error.retryAfterSeconds ?? RETRY_SECONDS);
    else if (
      error instanceof RelayerError &&
      [400, 404, 405, 501].includes(error.httpStatus)
    ) {
      // An older relayer: memos by hash only.
      state.unsupported = true;
      return { memos, complete: false, through: -1, unavailable: true };
    } else {
      // A feed that times out or fails while reads by hash may still work: those, for a while.
      state.failedUntil = now + 1000 * FAILED_SECONDS;
      return { memos, complete: false, through, unavailable: true };
    }
  } finally {
    try {
      store.feedPoints?.save(state.points);
    } catch {
      // Points only save requests.
    }
  }
  return { memos, complete, through };
}
