/**
 * Relayers and the memo store, by the relayer's wire contract on the hash-based pool
 * (`scripts/tests/fixtures/relayer-wire/hash-based/types.ts`, #558; operator guide
 * docs/operations/SIMPLE_RELAYER.md).
 *
 * A relayed action binds `relayer = quote.relayer` and `expiry = quote.deadline`.
 * A withdrawal or conversion pays `fee = quote.fee` out of `publicOut`; every other transact
 * (a pending, link or direct payment, a claim, a refund, a split) is a `transfer` whose output 2 is
 * the relayer's fee note `noteCommitment(feePosition, fee, feeNote.pre)` in the spent position; a
 * `consolidate` is a `transfer`-shaped transact paying the fee note, then the consolidation.
 * A conversion binds its destination and owner precommitment to the conversion adapter.
 *
 * Every action carries a 1,502-byte memo; the proof binds `memoHash = keccak256(memo)`, and
 * receivers fetch memos from the store by that hash (SPEC §4.13).
 *
 * An action whose notes no committed root holds proves against the pool's current root, which its
 * transaction commits inline; its quote is asked with `newRoot` and prices that commit's gas in
 * the one fee. A limit order, filled later, needs a committed root instead (`IntentRequest`).
 *
 * A relayer with batch settlement (`RelayInfo.batch`) also quotes the batch route for payments,
 * claims, refunds and withdrawals (`isBatchable`): the action is proved as a batch slot
 * (`proveBatch`, bound to `BATCH_TAG`), sent in the same sealed submission, and waits in the
 * relayer's queue (`RelayStatus.state`: `queued`, `aggregating`, `settling`, then `settled`, or
 * `skipped`, `released` or `expired`) until the batch's fees cover its cost, for at most the
 * quote's deadline. Its quote names a fee tier (`BATCH_TIERS`: the slot pays its share of a batch
 * of that many slots) and how long it may wait (`BATCH_WINDOWS`, bound as its deadline); one
 * request answers a quote for every tier at every wait (`batchQuotes`). The
 * relayer's queue, its gas against its 30-day median and its forecasts are public
 * (`GET /relay/batch`, `RelayBatchState`). Sending it on the direct route instead spends the same notes, so the pool
 * runs only one of the two, and a slot whose notes were spent is skipped and never charged.
 */
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { admittedFetch } from "../admission.js";
import { MEMO_BYTES, memoHash as hashOf } from "./memo.js";
import {
  BATCH_TIERS,
  BATCH_WINDOWS,
  DEFAULT_BATCH_WINDOW,
  FRESH_ROOT_BATCH_WINDOW,
  isBatchTier,
  isBatchWindow,
  RELAY_BATCH_OPERATIONS,
  RELAY_OPERATIONS,
  relayEnqueue,
  relayPaysPublicFee,
  relaySizeClass,
  type RelayBatchQuote,
  type RelayItem,
  type RelayOperation,
  type RelayQuote,
  type RelayRoute,
  type BatchTier,
  type BatchWindow,
} from "./relayEnvelope.js";
import type {
  BatchSlotResult,
  ConsolidateResult,
  TransactResult,
} from "./types.js";
import { abortable, pause } from "./wait.js";

export type {
  RelayOperation,
  RelayQuote,
  RelayRoute,
} from "./relayEnvelope.js";

/**
 * A relayer, for one action (one quote). The wallet binds `executor` and `deadline` in the proof's
 * context, pays the fee the quote names, and hands the proof and memo to `submit`.
 */
export interface PositionActionRelay {
  /**
   * `batch`: the wallet proves a batch slot (`proveBatch`) and the relayer queues it for its
   * batch; absent or `direct`: one transaction for one proof.
   */
  route?: RelayRoute;
  /** A batch slot's fee tier and how long it may wait, as its quote was asked. */
  tier?: BatchTier;
  timeoutSeconds?: BatchWindow;
  /** The quote's id: also the id of its status (`relayClient().status`). */
  quoteId?: string;
  /** The quote's pricing disclosure, including on replacement quotes. */
  networkCost?: RelayQuote["networkCost"];
  /** The address that submits: bound as `relayer` in the proof's context. */
  executor: string;
  /** The quote's deadline: bound as every action's `expiry`. */
  deadline: bigint;
  /** The position the fee is paid in: the spent position. */
  feePosition?: string;
  /** A private fee note (output 2): the relayer's `pre` and the shares. */
  fee?: { precommitment: string; shares: bigint };
  /** A withdrawal or conversion's public fee, in token units out of `publicOut`. */
  publicFee?: bigint;
  /**
   * The fee prices the inline commit of the pool's current root (the quote was asked with
   * `newRoot`): the proof may name that root.
   */
  newRoot?: boolean;
  /** The same action quoted again, with or without the inline commit priced in. */
  requote?(newRoot: boolean): Promise<PositionActionRelay>;
  /**
   * The most this action may pay the relayer, in its fee's units (`fee.shares`, else
   * `publicFee`). When the wallet asks again with the inline commit priced in (`requote`), a
   * quote that charges more is refused (`RelayFeeRoseError`) before anything is proved. Unset,
   * it is this quote's own fee: the one the person reviewed.
   */
  maxFee?: bigint;
  /**
   * Sends the proved action and its memo; a consolidation also carries the transact that pays its
   * fee (`paying`). Resolves once the relayer accepted it, with the transaction when it knows it
   * (and a batch slot's status, `queued`); the wallet then follows the chain, not the relayer.
   */
  submit(
    operation: RelayOperation,
    proof: TransactResult | BatchSlotResult | ConsolidateResult,
    memo: string,
    paying?: { proof: TransactResult; memo: string },
    conversionPrecommitment?: string,
  ): Promise<{ transactionHash?: string; status?: RelayStatus } | void>;
  /** A relay for another action of the same flow (a quote serves one submission). */
  next?(
    operation: RelayOperation,
    position: string,
    options?: { newRoot?: boolean },
  ): Promise<PositionActionRelay>;
}

/** Memos by their hash. */
export interface MemoStore {
  /** The memo bound by `memoHash`, or undefined when the store has none.
   * Reject failed reads, including corrupt responses, so recovery can retry them. */
  get(memoHash: string): Promise<string | undefined>;
  /** Keeps a memo; the store indexes it by its own `keccak256`. */
  put(memo: string): Promise<void>;
  /**
   * The store's feed (`GET /memos/feed`): at most `limit` (500) backed memos after sequence
   * `after`, in the order their events were indexed. A wallet reads new memos through it and asks
   * by hash only for the logs it lacks. It asks for every page from where it starts, so a read
   * says nothing about which payments are the reader's. A 429 rejects with `RateLimitedError`.
   */
  feed?(after: number, limit: number): Promise<MemoFeedPage>;
  /**
   * Where the feed's sequences meet blocks, kept between pages loads (public: the same for every
   * reader). Without it they are found again on the first read of each page load.
   */
  feedPoints?: {
    load(): readonly (readonly [number, number])[] | undefined;
    save(points: readonly (readonly [number, number])[]): void;
  };
}

/** One page of a memo store's feed (`MemoStore.feed`). */
export interface MemoFeedPage {
  entries: {
    sequence: number;
    memoHash: string;
    /** The block of the log that binds it. */
    block: number;
    /** 0x hex; undefined when the bytes are not the memo `memoHash` binds. */
    memo?: string;
  }[];
  /** The last sequence in `entries`, or `after` when there are none. */
  next: number;
  hasMore: boolean;
  head: number;
}

/** Memos one feed page holds at most (the relayer's limit). */
export const MEMO_FEED_PAGE = 500;

/** Memo reads a wallet keeps in flight at once while it scans the pool's logs. */
export const MEMO_READS_AT_ONCE = 8;

/**
 * The memos bound by `hashes`, in the same order, read `atOnce` at a time. A memo the store
 * lacks, or one whose read fails, is undefined. Every reader asks for every log's memo, so
 * reading them side by side reveals nothing the same reads one by one would not.
 * `onReadError` reports the index of a failed request so a scanner can distinguish
 * a temporarily unavailable store from an ordinary "not found" response.
 */
export async function readMemos(
  store: MemoStore,
  hashes: readonly string[],
  atOnce = MEMO_READS_AT_ONCE,
  onReadError?: (index: number) => void,
): Promise<(string | undefined)[]> {
  const memos = new Array<string | undefined>(hashes.length);
  let next = 0;
  const reader = async () => {
    while (next < hashes.length) {
      const index = next++;
      try {
        const hash = hashes[index];
        const memo = await store.get(hash);
        // Custom stores need the same check as HTTP. Retry corrupt reads
        // independently of which wallet (if any) can open the envelope.
        if (memo !== undefined && hashOf(memo) !== hash.toLowerCase())
          throw new Error("Memo store returned a different memo");
        memos[index] = memo;
      } catch {
        memos[index] = undefined;
        onReadError?.(index);
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(Math.max(1, atOnce), hashes.length) },
      reader,
    ),
  );
  return memos;
}

/** A store in memory: for tests, and for a wallet that delivers memos itself. */
export function memoryMemoStore(): MemoStore & { size(): number } {
  const memos = new Map<string, string>();
  return {
    get: async (hash) => memos.get(hash.toLowerCase()),
    put: async (memo) => {
      memos.set(hashOf(memo), memo.toLowerCase());
    },
    size: () => memos.size,
  };
}

const withSlash = (base: string) => (base.endsWith("/") ? base : `${base}/`);

/** Bound the decoded stream even if the response omits Content-Length or is compressed. */
async function readMemoBytes(response: Response): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing memo response body");
  const bytes = new Uint8Array(MEMO_BYTES);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.length > MEMO_BYTES - size) {
        await reader.cancel().catch(() => undefined);
        throw new Error("Oversized memo response");
      }
      bytes.set(value, size);
      size += value.length;
    }
  } finally {
    reader.releaseLock();
  }
  if (size !== MEMO_BYTES) throw new Error("Incomplete memo response");
  return bytes;
}

/** A response body as text, refused past `max` bytes. */
async function readBoundedText(response: Response, max: number) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing response body");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max) {
        await reader.cancel().catch(() => undefined);
        throw new Error("Oversized response");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return new TextDecoder().decode(bytes);
}

const safe = (value: unknown, min = 0): value is number =>
  Number.isSafeInteger(value) && (value as number) >= min;

/** A memo given as base64, as 0x hex when it is the memo `memoHash` binds. */
function feedMemo(base64: unknown, memoHash: string): string | undefined {
  if (typeof base64 !== "string" || base64.length > 4 * MEMO_BYTES) return;
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  } catch {
    return;
  }
  if (bytes.length !== MEMO_BYTES || hashOf(bytes) !== memoHash) return;
  return `0x${bytesToHex(bytes)}`;
}

/**
 * A feed page as `GET /memos/feed` answers it, checked: sequences after `after` in order, each
 * memo's bytes against its hash (a memo that does not match is left out of the page's memos, so the
 * wallet asks for it by hash).
 */
export function readMemoFeedPage(
  body: unknown,
  after: number,
  limit = MEMO_FEED_PAGE,
): MemoFeedPage {
  const page = body as {
    entries?: unknown;
    next?: unknown;
    hasMore?: unknown;
    head?: unknown;
  } | null;
  if (
    !page ||
    !Array.isArray(page.entries) ||
    page.entries.length > limit ||
    !safe(page.next, after) ||
    typeof page.hasMore !== "boolean" ||
    !safe(page.head)
  )
    throw new Error("The memo feed answered an invalid page");
  let last = after;
  const entries = page.entries.map((entry: unknown) => {
    const e = entry as {
      sequence?: unknown;
      memoHash?: unknown;
      block?: unknown;
      memo?: unknown;
    } | null;
    const memoHash =
      typeof e?.memoHash === "string" ? e.memoHash.toLowerCase() : "";
    if (
      !safe(e?.sequence, last + 1) ||
      !/^0x[0-9a-f]{64}$/.test(memoHash) ||
      !safe(e?.block)
    )
      throw new Error("The memo feed answered an invalid page");
    last = e.sequence as number;
    const memo = feedMemo(e.memo, memoHash);
    return {
      sequence: last,
      memoHash,
      block: e.block as number,
      ...(memo ? { memo } : {}),
    };
  });
  if ((page.next as number) < last)
    throw new Error("The memo feed answered an invalid page");
  return {
    entries,
    next: page.next as number,
    hasMore: page.hasMore,
    head: page.head as number,
  };
}

/**
 * The relayer's memo store over HTTP: `GET /memos/{memoHash}` and `PUT /memos/{memoHash}`, the
 * memo's 1,502 bytes as `application/octet-stream`, and `GET /memos/feed` (`MemoStore.feed`). A
 * memo is accepted only if it hashes to the bound value, so a store can withhold a memo but never
 * alter one.
 */
export function httpMemoStore(
  base: string,
  request: typeof fetch = fetch,
): MemoStore {
  const url = (hash: string) =>
    new URL(`memos/${hash.toLowerCase()}`, withSlash(base)).toString();
  return {
    async get(hash) {
      const response = await request(url(hash));
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        if (response.status === 404) return undefined;
        throw new Error(`Memo store: ${response.status}`);
      }
      const bytes = await readMemoBytes(response);
      if (hashOf(bytes) !== hash.toLowerCase())
        throw new Error("Memo store returned a different memo");
      return `0x${bytesToHex(bytes)}`;
    },
    async feed(after, limit) {
      const response = await request(
        new URL(
          `memos/feed?after=${after}&limit=${limit}`,
          withSlash(base),
        ).toString(),
      );
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        if (response.status === 429)
          throw new RateLimitedError(
            retryAfterSeconds(response.headers.get("retry-after")),
          );
        throw new RelayerError(
          response.status,
          `Memo feed: ${response.status}`,
        );
      }
      // About 2 KB a memo as base64 in JSON.
      const text = await readBoundedText(response, limit * 2_200 + 4_096);
      return readMemoFeedPage(JSON.parse(text), after, limit);
    },
    async put(memo) {
      const digits = memo.startsWith("0x") ? memo.slice(2) : memo;
      if (digits.length !== 2 * MEMO_BYTES)
        throw new Error("A memo is 1,502 bytes");
      const bytes = hexToBytes(digits);
      // A write carries the relayer's admission work, as every other write does.
      const response = await admittedFetch(request, url(hashOf(memo)), {
        method: "PUT",
        headers: { "content-type": "application/octet-stream" },
        body: bytes,
      });
      if (!response.ok) throw new Error(`Memo store: ${response.status}`);
    },
  };
}

/** `GET /relay/info`, the fields the wallet reads. */
export interface RelayInfo {
  stack: "hash-based";
  chainId: string;
  pool: string;
  relayer: string;
  submissionKey: string;
  operations: RelayOperation[];
  /**
   * Present only when the relayer settles batches on this deployment (`readRelayBatchInfo`): slots
   * per batch, its fee tiers and default, the waits it quotes, and the operations it batches.
   */
  batch?: RelayBatchInfo;
}
export interface RelayBatchInfo {
  slots: number;
  operations: RelayOperation[];
  tiers: BatchTier[];
  defaultTier: BatchTier;
  windows: BatchWindow[];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
/** A list of distinct values each `allowed`, at least one, in ascending order. */
const ascending = <T>(value: unknown, allowed: readonly T[]): value is T[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every(
    (item, i) =>
      allowed.includes(item as T) &&
      (i === 0 || (value[i - 1] as number) < item),
  );

/**
 * `/relay/info`'s `batch` section as the wallet reads it, or undefined when it is missing or does
 * not hold together (the route is then not offered): slots 1–16, operations of
 * `RELAY_BATCH_OPERATIONS`, tiers of `BATCH_TIERS` with the default among them, and waits of
 * `BATCH_WINDOWS`.
 */
export function readRelayBatchInfo(value: unknown): RelayBatchInfo | undefined {
  if (!isObject(value)) return undefined;
  const { slots, operations, tiers, defaultTier, windows } = value;
  if (
    !Number.isInteger(slots) ||
    (slots as number) < 1 ||
    (slots as number) > 16 ||
    !Array.isArray(operations) ||
    !operations.length ||
    !operations.every((op) => RELAY_BATCH_OPERATIONS.includes(op)) ||
    !ascending(tiers, BATCH_TIERS) ||
    !isBatchTier(defaultTier) ||
    !tiers.includes(defaultTier) ||
    !ascending(windows, BATCH_WINDOWS)
  )
    return undefined;
  return {
    slots: slots as number,
    operations: [...new Set(operations as RelayOperation[])],
    tiers: [...tiers],
    defaultTier,
    windows: [...windows],
  };
}

/** The relayer's gas, judged against its 30-day median (`RelayBatchState.gas`), in wei. */
export interface RelayBatchGas {
  /** The start price fees are judged at now: the next base fee plus 12.5% and the tip. */
  priceWei: bigint;
  /** The next base fee (Ethereum mainnet's on Sepolia). */
  baseFeeWei: bigint;
  /** The median of hourly median base fees over 30 days; null until any samples. */
  median30dWei: bigint | null;
  /** Hourly samples behind the median. */
  hours: number;
  /** Unix seconds of the oldest sample; null when none. */
  since: number | null;
  source: "ethereum-mainnet" | "chain";
}
/** One forecast of `GET /relay/batch`: a slot of `tier` that may wait `window` seconds. */
export interface RelayBatchForecast {
  tier: BatchTier;
  window: BatchWindow;
  /** Seconds until such a slot likely settles; null without recent arrivals. */
  etaSeconds: number | null;
  /** The chance it settles before its deadline, 0–1. */
  probability: number;
}
/** The relayer's batch queue now, `GET /relay/batch` with the route on. */
export interface RelayBatchLive {
  enabled: true;
  operations: RelayOperation[];
  slots: number;
  tiers: BatchTier[];
  defaultTier: BatchTier;
  windows: BatchWindow[];
  marginBps: number;
  /** The block the state was read at, and when (Unix seconds). */
  block: number;
  updatedAt: number;
  queue: {
    /** Live slots waiting, not counting a batch in flight. */
    queued: number;
    oldestWaitSeconds: number | null;
    /** The queued fees over the batch's cost with its margin at the start price, ×10,000. */
    coverageBps: number;
    /** The start price at or below which the queued slots are covered; null when empty. */
    triggerGasPriceWei: bigint | null;
    /** More slots of each tier needed to cover the batch at today's price; null past 16. */
    toFill: Record<BatchTier, number | null>;
    /** The earliest slot deadline (Unix seconds); null when empty. */
    nextDeadline: number | null;
  };
  inFlight: {
    stage: "aggregating" | "settling";
    slots: number;
    startedAt: number;
    etaSeconds: number | null;
  } | null;
  gas: RelayBatchGas;
  forecast: RelayBatchForecast[];
  history: {
    admitted24h: number;
    settled24h: number;
    batches24h: number;
    medianWaitSeconds: number | null;
    lastSettledAt: number | null;
    aggregationSeconds: number | null;
  };
}
/** `GET /relay/batch` with the route off: why, and the gas when the relayer still reads it. */
export interface RelayBatchOff {
  enabled: false;
  reason?: string;
  gas?: RelayBatchGas;
}
export type RelayBatchState = RelayBatchLive | RelayBatchOff;

const count = (value: unknown, max = Number.MAX_SAFE_INTEGER) =>
  Number.isSafeInteger(value) &&
  (value as number) >= 0 &&
  (value as number) <= max;
const countOrNull = (value: unknown) => value === null || count(value);
const wei = (value: unknown) =>
  typeof value === "string" && /^(0|[1-9][0-9]{0,77})$/.test(value);
const weiOrNull = (value: unknown) => value === null || wei(value);

function readGas(value: unknown): RelayBatchGas {
  if (
    !isObject(value) ||
    !wei(value.priceWei) ||
    !wei(value.baseFeeWei) ||
    !weiOrNull(value.median30dWei) ||
    !count(value.hours) ||
    !countOrNull(value.since) ||
    !["ethereum-mainnet", "chain"].includes(value.source as string)
  )
    throw new Error("Invalid relayer batch gas.");
  return {
    priceWei: BigInt(value.priceWei as string),
    baseFeeWei: BigInt(value.baseFeeWei as string),
    median30dWei:
      value.median30dWei === null ? null : BigInt(value.median30dWei as string),
    hours: value.hours as number,
    since: value.since as number | null,
    source: value.source as RelayBatchGas["source"],
  };
}

/**
 * `GET /relay/batch` as the wallet reads it, or an error when it doesn't hold together: every
 * count a whole number, every wei amount a decimal string, tiers and waits the route's own,
 * a forecast for listed ones with a probability in [0, 1]. With the route off, only why (and the
 * gas, when present) is read.
 */
export function validateRelayBatchState(value: unknown): RelayBatchState {
  const fail = (): never => {
    throw new Error("Invalid relayer batch state.");
  };
  if (!isObject(value) || typeof value.enabled !== "boolean") return fail();
  if (!value.enabled) {
    if (value.reason !== undefined && typeof value.reason !== "string") fail();
    return {
      enabled: false,
      ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
      ...(value.gas !== undefined ? { gas: readGas(value.gas) } : {}),
    };
  }
  const info = readRelayBatchInfo(value);
  const { queue, inFlight, forecast, history } = value;
  if (
    !info ||
    !count(value.marginBps, 100_000) ||
    !count(value.block) ||
    !count(value.updatedAt) ||
    !isObject(queue) ||
    !isObject(history) ||
    !Array.isArray(forecast) ||
    (inFlight !== null && !isObject(inFlight))
  )
    return fail();
  const toFill = queue.toFill as Record<string, unknown> | undefined;
  if (
    !count(queue.queued) ||
    !countOrNull(queue.oldestWaitSeconds) ||
    !count(queue.coverageBps) ||
    !weiOrNull(queue.triggerGasPriceWei) ||
    !countOrNull(queue.nextDeadline) ||
    !isObject(toFill) ||
    !BATCH_TIERS.every((tier) => countOrNull(toFill[String(tier)] ?? null))
  )
    fail();
  if (
    inFlight &&
    (!["aggregating", "settling"].includes(inFlight.stage as string) ||
      !count(inFlight.slots, 16) ||
      !count(inFlight.startedAt) ||
      !countOrNull(inFlight.etaSeconds ?? null))
  )
    fail();
  for (const entry of forecast)
    if (
      !isObject(entry) ||
      !isBatchTier(entry.tier) ||
      !info.tiers.includes(entry.tier) ||
      !isBatchWindow(entry.window) ||
      !info.windows.includes(entry.window) ||
      !countOrNull(entry.etaSeconds) ||
      typeof entry.probability !== "number" ||
      !(entry.probability >= 0 && entry.probability <= 1)
    )
      fail();
  if (
    !count(history.admitted24h) ||
    !count(history.settled24h) ||
    !count(history.batches24h) ||
    !countOrNull(history.medianWaitSeconds) ||
    !countOrNull(history.lastSettledAt) ||
    !countOrNull(history.aggregationSeconds)
  )
    fail();
  return {
    enabled: true,
    ...info,
    marginBps: value.marginBps as number,
    block: value.block as number,
    updatedAt: value.updatedAt as number,
    queue: {
      queued: queue.queued as number,
      oldestWaitSeconds: queue.oldestWaitSeconds as number | null,
      coverageBps: queue.coverageBps as number,
      triggerGasPriceWei:
        queue.triggerGasPriceWei === null
          ? null
          : BigInt(queue.triggerGasPriceWei as string),
      toFill: Object.fromEntries(
        BATCH_TIERS.map((tier) => [tier, toFill?.[String(tier)] ?? null]),
      ) as Record<BatchTier, number | null>,
      nextDeadline: queue.nextDeadline as number | null,
    },
    inFlight: inFlight
      ? {
          stage: inFlight.stage as "aggregating" | "settling",
          slots: inFlight.slots as number,
          startedAt: inFlight.startedAt as number,
          etaSeconds: (inFlight.etaSeconds ?? null) as number | null,
        }
      : null,
    gas: readGas(value.gas),
    forecast: (forecast as Record<string, unknown>[]).map((entry) => ({
      tier: entry.tier as BatchTier,
      window: entry.window as BatchWindow,
      etaSeconds: entry.etaSeconds as number | null,
      probability: entry.probability as number,
    })),
    history: {
      admitted24h: history.admitted24h as number,
      settled24h: history.settled24h as number,
      batches24h: history.batches24h as number,
      medianWaitSeconds: history.medianWaitSeconds as number | null,
      lastSettledAt: history.lastSettledAt as number | null,
      aggregationSeconds: history.aggregationSeconds as number | null,
    },
  };
}

/**
 * A batch slot's state at the relayer: waiting for enough fees (`queued`), in an aggregate
 * (`aggregating`), in its settlement transactions (`settling`), then final: `settled`, `skipped`
 * by the pool or the relayer (`reason` says why, such as a note spent first), `released`
 * (dropped before it could settle in time, never charged) or `expired`.
 */
export type BatchSlotState =
  | "queued"
  | "aggregating"
  | "settling"
  | "settled"
  | "skipped"
  | "released"
  | "expired";
export const FINAL_BATCH_SLOT_STATES: readonly BatchSlotState[] = [
  "settled",
  "skipped",
  "released",
  "expired",
];
/** Whether a batch slot in `state` waits no more: settled, or dropped and never charged. */
export const isFinalBatchSlot = (state: string) =>
  (FINAL_BATCH_SLOT_STATES as readonly string[]).includes(state);

/** `GET /relay/status/{quote.id}`. */
export interface RelayStatus {
  /** A direct action's state, or a batch slot's (`BatchSlotState`). */
  state: string;
  executionState?: string;
  transactionHash?: string;
  /** Why a batch slot was skipped, or a submission refused (`invalid`). */
  reason?: string;
  /** A refused submission's reason, in words. */
  message?: string;
  followUp?: { kind: "consolidate"; state: string; transactionHash?: string };
}

/** Only canonical transaction hashes can be persisted in the account. */
export function transactionHashOf(value: unknown): string | undefined {
  const text = typeof value === "string" ? value.toLowerCase() : "";
  return /^0x[0-9a-f]{64}$/.test(text) ? text : undefined;
}

/** Normalise both the initial submission and all subsequent status updates. */
function readRelayStatus(status: RelayStatus): RelayStatus {
  const clean = (record: { transactionHash?: string }) => {
    const hash = transactionHashOf(record.transactionHash);
    if (hash) record.transactionHash = hash;
    else delete record.transactionHash;
  };
  clean(status);
  if (status.followUp) clean(status.followUp);
  return status;
}

/**
 * Whether the relayer settles `operation` on the batch route: the relay operations of
 * `RELAY_BATCH_OPERATIONS` that `info.batch` lists.
 */
export function relayBatches(
  info: Pick<RelayInfo, "batch">,
  operation: RelayOperation,
): boolean {
  return (
    RELAY_BATCH_OPERATIONS.includes(operation) &&
    !!info.batch?.operations.includes(operation)
  );
}

/**
 * A relayer's answer that is not a success: its HTTP status (`httpStatus`, not `status`, which
 * apps read as a JSON-RPC outage's), and its message when it sent one.
 */
export class RelayerError extends Error {
  override name = "RelayerError";
  constructor(
    readonly httpStatus: number,
    message: string,
    /** Why, when the relayer says: a refused simulation's contract error (`UnknownRoot`). */
    readonly reason?: string,
  ) {
    super(message);
  }
}

/** A store refused a read for now (429): ask again after `retryAfterSeconds`. */
export class RateLimitedError extends RelayerError {
  override name = "RateLimitedError";
  constructor(readonly retryAfterSeconds?: number) {
    super(429, "Relayer: 429");
  }
}

/** The longest a relay client waits out the relayer's `Retry-After` for one request, in all. */
export const RETRY_AFTER_LIMIT_SECONDS = 60;

/**
 * The seconds a `Retry-After` header asks for (RFC 9110 §10.2.3): a delay in seconds, or an
 * HTTP date (a date already past is 0). Undefined when the header is missing or neither.
 */
export function retryAfterSeconds(
  value: string | null | undefined,
  now = Date.now(),
): number | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  if (/^\d+$/.test(text)) return Number(text);
  // Each HTTP date form opens with the day's name.
  const at = /^[A-Za-z]{3}/.test(text) ? Date.parse(text) : NaN;
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, Math.ceil((at - now) / 1000));
}

/**
 * `request`, made to wait out a 429's `Retry-After` and then send the same request again. The
 * relayer refuses a write it has not admitted (one per client every 15 s) before it spends the
 * request's admission work, so the request is sent again as it was. Waits at most `limitSeconds`
 * for one request in all; a 429 asking for longer, or without a `Retry-After`, is returned as it
 * is. `signal` (or the request's own) stops the wait with its reason.
 */
export function retryingFetch(
  request: typeof fetch,
  options: { limitSeconds?: number; signal?: AbortSignal } = {},
): typeof fetch {
  const limit = options.limitSeconds ?? RETRY_AFTER_LIMIT_SECONDS;
  return async (input, init) => {
    let waited = 0;
    for (;;) {
      options.signal?.throwIfAborted();
      const response = await request(input, init);
      if (response.status !== 429) return response;
      const seconds = retryAfterSeconds(response.headers.get("retry-after"));
      // Each wait counts at least a second, so a relayer answering "0" is not asked forever.
      if (seconds === undefined || waited + Math.max(1, seconds) > limit)
        return response;
      await response.body?.cancel().catch(() => undefined);
      // A quarter second past the relayer's whole second, so the retry lands after its window.
      await pause(
        seconds * 1000 + 250,
        options.signal,
        init?.signal ?? undefined,
      );
      waited += Math.max(1, seconds);
    }
  };
}

/** The quote of `tier` waiting `window` among a batch answer's slots (`batchQuotes`), if any. */
export const batchQuote = (
  quotes: readonly RelayBatchQuote[],
  tier: BatchTier,
  window: BatchWindow,
): RelayQuote | undefined =>
  quotes.find((slot) => slot.quote.tier === tier && slot.window === window)
    ?.quote;

/** Throws unless `quote` is the relayer's for `operation` on `route` as it was asked. */
function checkQuote(
  quote: RelayQuote,
  operation: RelayOperation,
  feePosition: string,
  newRoot: boolean,
  route: RelayRoute,
  chain: { chainId: bigint; pool: string },
) {
  if (
    BigInt(quote.chainId) !== chain.chainId ||
    quote.pool.toLowerCase() !== chain.pool.toLowerCase() ||
    quote.operation !== operation ||
    BigInt(quote.feePosition) !== BigInt(feePosition) ||
    quote.sizeClass !== relaySizeClass(operation, route) ||
    Boolean(quote.feeNote) === relayPaysPublicFee(operation) ||
    quote.newRoot !== newRoot ||
    (quote.route ?? "direct") !== route ||
    (route === "batch" ? !isBatchTier(quote.tier) : quote.tier !== undefined)
  )
    throw new Error("The relayer quoted another action");
  // The id is saved with the action in flight, which the account document reads back.
  if (!isQuoteId(quote.id))
    throw new Error("The relayer's quote has no valid id");
}

/** A quote's id: 1 to 200 printable ASCII characters, as the account document keeps it. */
export const isQuoteId = (id: unknown): id is string =>
  typeof id === "string" && /^[\x21-\x7e]{1,200}$/.test(id);

/**
 * A relayer over HTTP. `quote` asks for one action's fee, with the inline commit of the pool's
 * current root priced in for `newRoot`, and `batchQuotes` for every batch slot of one at once;
 * `relay` turns a quote into the `PositionActionRelay` the wallet proves for.
 *
 * A request the relayer refuses with 429 is sent again after its `Retry-After`, waiting at most
 * `retryAfterLimitSeconds` (`RETRY_AFTER_LIMIT_SECONDS`) for it in all; `signal` stops a wait.
 */
export function relayClient(options: {
  url: string;
  chainId: bigint;
  pool: string;
  fetch?: typeof fetch;
  timeoutSeconds?: number;
  /** Per info or fee read, including admission, Retry-After and the response
   * body. Separate from quote validity and never applied to a submission. */
  quoteTimeoutMs?: number;
  retryAfterLimitSeconds?: number;
  signal?: AbortSignal;
}) {
  const request = retryingFetch(options.fetch ?? fetch, {
    limitSeconds: options.retryAfterLimitSeconds,
    signal: options.signal,
  });
  const at = (path: string) => new URL(path, withSlash(options.url)).toString();
  async function json<T>(response: Response): Promise<T> {
    const body = (await response.json().catch(() => ({}))) as T & {
      error?: string;
      message?: string;
      reason?: unknown;
    };
    if (!response.ok)
      throw new RelayerError(
        response.status,
        body.message ?? body.error ?? `Relayer: ${response.status}`,
        typeof body.reason === "string" ? body.reason : undefined,
      );
    return body;
  }
  const feeRead = <T>(read: (signal?: AbortSignal) => Promise<T>) => {
    if (options.quoteTimeoutMs === undefined) return read();
    const signal = AbortSignal.timeout(options.quoteTimeoutMs);
    return abortable(read(signal), signal);
  };
  const post = <T>(path: string, body: unknown) => {
    const send = async (signal?: AbortSignal) =>
      json<T>(
        await admittedFetch(request, at(path), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          ...(signal && { signal }),
        }),
      );
    return path === "relay/quote" ? feeRead(send) : send();
  };
  const readStatus = async (id: string, signal?: AbortSignal) =>
    json<RelayStatus>(
      await request(
        at(`relay/status/${encodeURIComponent(id)}`),
        signal ? { signal } : undefined,
      ),
    ).then(readRelayStatus);
  const client = {
    async info(): Promise<RelayInfo> {
      const { batch, ...info } = await feeRead(async (signal) =>
        json<RelayInfo>(
          await request(at("relay/info"), signal ? { signal } : undefined),
        ),
      );
      if (
        info.stack !== "hash-based" ||
        BigInt(info.chainId) !== options.chainId ||
        info.pool.toLowerCase() !== options.pool.toLowerCase()
      )
        throw new Error("This relayer serves another pool");
      const read = readRelayBatchInfo(batch);
      return read ? { ...info, batch: read } : info;
    },
    /** The relayer's batch queue now (`GET /relay/batch`), checked (`validateRelayBatchState`). */
    async batch(): Promise<RelayBatchState> {
      return validateRelayBatchState(
        await json<unknown>(await request(at("relay/batch"))),
      );
    },
    /**
     * One action's fee on the direct route, lasting the client's `timeoutSeconds`. With `newRoot`
     * it prices the inline commit of the pool's current root, for an action whose notes no
     * committed root holds.
     */
    async quote(
      operation: RelayOperation,
      feePosition: string,
      { newRoot = false }: { newRoot?: boolean } = {},
    ): Promise<RelayQuote> {
      if (!RELAY_OPERATIONS.includes(operation))
        throw new Error(`The relayer does not submit ${operation}`);
      const quote = await post<RelayQuote>("relay/quote", {
        operation,
        feePosition,
        timeoutSeconds: options.timeoutSeconds ?? 600,
        ...(newRoot ? { newRoot } : {}),
      });
      checkQuote(quote, operation, feePosition, newRoot, "direct", options);
      return quote;
    },
    /**
     * The batch route's slots for an action (a payment, claim, refund or withdrawal), from one
     * request: a quote for every fee tier at every wait the relayer offers
     * (`RelayBatchInfo.windows`), each its own quote, whose deadline is its wait away
     * (`batchQuote` finds one). With `newRoot` each prices the inline commit, as `quote` does.
     */
    async batchQuotes(
      operation: RelayOperation,
      feePosition: string,
      { newRoot = false }: { newRoot?: boolean } = {},
    ): Promise<RelayBatchQuote[]> {
      if (!RELAY_BATCH_OPERATIONS.includes(operation))
        throw new Error(`The relayer does not batch ${operation}`);
      const { quotes } = await post<{ quotes?: unknown }>("relay/quote", {
        operation,
        feePosition,
        route: "batch",
        ...(newRoot ? { newRoot } : {}),
      });
      if (!Array.isArray(quotes) || quotes.length === 0)
        throw new Error("The relayer quoted no batch slot");
      const seen = new Set<string>();
      for (const slot of quotes as RelayBatchQuote[]) {
        const key = `${slot?.quote?.tier}:${slot?.window}`;
        if (
          !isBatchWindow(slot?.window) ||
          !isBatchTier(slot?.quote?.tier) ||
          seen.has(key)
        )
          throw new Error("The relayer quoted another action");
        seen.add(key);
        checkQuote(
          slot.quote,
          operation,
          feePosition,
          newRoot,
          "batch",
          options,
        );
      }
      return quotes as RelayBatchQuote[];
    },
    /**
     * The relay a wallet proves for under `quote`: its fee, which prices the inline commit when
     * the quote was asked with `newRoot`. A consolidation run first (`next`) is quoted on its
     * own. A batch quote's relay keeps the wait it was asked with (`timeoutSeconds`), so a quote
     * again (`requote`) asks the same, but never more than `FRESH_ROOT_BATCH_WINDOW` with the
     * inline commit.
     */
    relay(
      quote: RelayQuote,
      { timeoutSeconds }: { timeoutSeconds?: BatchWindow } = {},
    ): PositionActionRelay {
      const operation = quote.operation;
      const fee = BigInt(quote.fee);
      const route = quote.route ?? "direct";
      const batch = route === "batch";
      const wait = timeoutSeconds ?? DEFAULT_BATCH_WINDOW;
      return {
        route,
        ...(batch ? { tier: quote.tier, timeoutSeconds: wait } : {}),
        quoteId: quote.id,
        networkCost: quote.networkCost,
        executor: quote.relayer,
        deadline: BigInt(quote.deadline),
        feePosition: quote.feePosition,
        newRoot: quote.newRoot,
        ...(relayPaysPublicFee(operation)
          ? { publicFee: fee }
          : { fee: { precommitment: quote.feeNote!.pre, shares: fee } }),
        submit: async (
          operation,
          proof,
          memo,
          paying,
          conversionPrecommitment,
        ) => {
          if (operation !== quote.operation)
            throw new Error(
              `The quote is for ${quote.operation}, not ${operation}`,
            );
          const items: RelayItem[] = paying
            ? [paying, { proof, memo }]
            : [{ proof, memo, conversionPrecommitment }];
          const status = await post<RelayStatus>(
            "relay/submit",
            relayEnqueue(quote, items),
          ).then(readRelayStatus);
          // A 202 can carry a refusal: nothing is queued. It fails as any other refused submit.
          if (status.state === "invalid")
            throw new RelayerError(
              422,
              status.message ?? "The relayer refused this action",
              status.reason,
            );
          // The executor journal knows a hash as soon as it signs. That alone
          // does not mean a node accepted the transaction for broadcast.
          const sent = ["broadcast", "confirming", "confirmed"].includes(
            status.executionState ?? status.state,
          );
          return {
            transactionHash: batch || sent ? status.transactionHash : undefined,
            status,
          };
        },
        requote: async (newRoot) => {
          const again =
            newRoot && wait > FRESH_ROOT_BATCH_WINDOW
              ? FRESH_ROOT_BATCH_WINDOW
              : wait;
          const next = batch
            ? batchQuote(
                await client.batchQuotes(operation, quote.feePosition, {
                  newRoot,
                }),
                quote.tier!,
                again,
              )
            : await client.quote(operation, quote.feePosition, { newRoot });
          if (!next)
            throw new Error("The relayer no longer offers this batch slot");
          // A rotation calls for a new review before proving for another
          // executor or sealing the submission to another recipient.
          if (
            next.transport !== "private-queue" ||
            next.submissionKey !== quote.submissionKey ||
            next.relayer.toLowerCase() !== quote.relayer.toLowerCase()
          )
            throw new Error(
              "The relayer configuration changed. Refresh before trying again.",
            );
          return client.relay(next, {
            timeoutSeconds: batch ? again : undefined,
          });
        },
        next: async (next, position, { newRoot = false } = {}) =>
          client.relay(await client.quote(next, position, { newRoot })),
      };
    },
    status: (id: string) => readStatus(id),
    /**
     * Follows a batch slot (`quote.id`) until it is final (`isFinalBatchSlot`), reporting each
     * state it sees to `onStatus`. Polls every `pollMilliseconds` (5,000); `signal` stops it with
     * its reason. A 404 ends the wait. Other failed polls are tried again at the next interval.
     */
    async followBatch(
      id: string,
      {
        pollMilliseconds = 5000,
        signal: caller,
        onStatus,
      }: {
        pollMilliseconds?: number;
        signal?: AbortSignal;
        onStatus?: (status: RelayStatus) => void;
      } = {},
    ): Promise<RelayStatus> {
      const signal =
        caller && options.signal
          ? AbortSignal.any([caller, options.signal])
          : (caller ?? options.signal);
      let last: string | undefined;
      for (;;) {
        signal?.throwIfAborted();
        // Forward cancellation to fetch and Retry-After. Stop waiting even if
        // the supplied transport ignores the signal.
        const status = await abortable(
          readStatus(id, signal).catch((error: unknown) => {
            if (error instanceof RelayerError && error.httpStatus === 404)
              throw error;
            return undefined;
          }),
          signal,
        );
        signal?.throwIfAborted();
        if (status && status.state !== last) {
          last = status.state;
          onStatus?.(status);
          signal?.throwIfAborted();
        }
        if (status && isFinalBatchSlot(status.state)) return status;
        await pause(pollMilliseconds, signal);
      }
    },
    memos: httpMemoStore(options.url, request),
  };
  return client;
}
