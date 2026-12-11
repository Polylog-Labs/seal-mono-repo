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
 * quote's deadline. Sending it on the direct route instead spends the same notes, so the pool
 * runs only one of the two, and a slot whose notes were spent is skipped and never charged.
 */
import { admittedFetch } from "../admission.js";
import { MEMO_BYTES, memoHash as hashOf } from "./memo.js";
import {
  RELAY_BATCH_OPERATIONS,
  RELAY_OPERATIONS,
  relayEnqueue,
  relayPaysPublicFee,
  relaySizeClass,
  type RelayItem,
  type RelayOperation,
  type RelayQuote,
  type RelayRoute,
} from "./relayEnvelope.js";
import type {
  BatchSlotResult,
  ConsolidateResult,
  TransactResult,
} from "./types.js";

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
  /** The quote's id: also the id of its status (`relayClient().status`). */
  quoteId?: string;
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
  /** The memo bound by `memoHash`, or undefined when the store has none. */
  get(memoHash: string): Promise<string | undefined>;
  /** Keeps a memo; the store indexes it by its own `keccak256`. */
  put(memo: string): Promise<void>;
}

/** Memo reads a wallet keeps in flight at once while it scans the pool's logs. */
export const MEMO_READS_AT_ONCE = 8;

/**
 * The memos bound by `hashes`, in the same order, read `atOnce` at a time. A memo the store
 * lacks, or one whose read fails, is undefined. Every reader asks for every log's memo, so
 * reading them side by side reveals nothing the same reads one by one would not.
 */
export async function readMemos(
  store: MemoStore,
  hashes: readonly string[],
  atOnce = MEMO_READS_AT_ONCE,
): Promise<(string | undefined)[]> {
  const memos = new Array<string | undefined>(hashes.length);
  let next = 0;
  const reader = async () => {
    while (next < hashes.length) {
      const index = next++;
      memos[index] = await store.get(hashes[index]).catch(() => undefined);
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
const hex = (b: Uint8Array) =>
  `0x${Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")}`;
const unhex = (s: string) =>
  Uint8Array.from(
    (s.startsWith("0x") ? s.slice(2) : s).match(/../g) ?? [],
    (x) => parseInt(x, 16),
  );

/**
 * The relayer's memo store over HTTP: `GET /memos/{memoHash}` and `PUT /memos/{memoHash}`, the
 * memo's 1,502 bytes as `application/octet-stream`. A memo is accepted only if it hashes to the
 * bound value, so a store can withhold a memo but never alter one.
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
      if (response.status === 404) return undefined;
      if (!response.ok) throw new Error(`Memo store: ${response.status}`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length !== MEMO_BYTES) return undefined;
      const memo = hex(bytes);
      return hashOf(memo) === hash.toLowerCase() ? memo : undefined;
    },
    async put(memo) {
      const bytes = unhex(memo);
      if (bytes.length !== MEMO_BYTES) throw new Error("A memo is 1,502 bytes");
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
   * Present only when the relayer settles batches on this deployment: slots per batch, the batch
   * quote's lifetime in seconds, its margin over cost, and the operations it batches.
   */
  batch?: RelayBatchInfo;
}
export interface RelayBatchInfo {
  slots: number;
  quoteSeconds: number;
  margin: number;
  operations: RelayOperation[];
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
  /** Why a batch slot was skipped. */
  reason?: string;
  followUp?: { kind: "consolidate"; state: string; transactionHash?: string };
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

/** Resolves after `ms`, or rejects with the signal's reason once one of `signals` aborts. */
function pause(ms: number, signals: (AbortSignal | undefined)[]) {
  const live = signals.filter((s): s is AbortSignal => !!s);
  return new Promise<void>((resolve, reject) => {
    const aborted = live.find((s) => s.aborted);
    if (aborted) return reject(aborted.reason);
    const stop = (signal: AbortSignal) => () => {
      clearTimeout(timer);
      done();
      reject(signal.reason);
    };
    const stops = live.map((s) => [s, stop(s)] as const);
    const done = () =>
      stops.forEach(([s, f]) => s.removeEventListener("abort", f));
    const timer = setTimeout(() => {
      done();
      resolve();
    }, ms);
    stops.forEach(([s, f]) => s.addEventListener("abort", f, { once: true }));
  });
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
      await pause(seconds * 1000 + 250, [
        options.signal,
        init?.signal ?? undefined,
      ]);
      waited += Math.max(1, seconds);
    }
  };
}

/**
 * A relayer over HTTP. `quote` asks for one action's fee, with the inline commit of the pool's
 * current root priced in for `newRoot`; `relay` turns a quote into the `PositionActionRelay` the
 * wallet proves for.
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
  const post = async <T>(path: string, body: unknown) =>
    json<T>(
      await admittedFetch(request, at(path), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  const client = {
    async info(): Promise<RelayInfo> {
      const info = await json<RelayInfo>(await request(at("relay/info")));
      if (
        info.stack !== "hash-based" ||
        BigInt(info.chainId) !== options.chainId ||
        info.pool.toLowerCase() !== options.pool.toLowerCase()
      )
        throw new Error("This relayer serves another pool");
      return info;
    },
    /**
     * One action's fee. With `newRoot` it prices the inline commit of the pool's current root,
     * for an action whose notes no committed root holds. With `route: "batch"`, a slot of the
     * relayer's batch (a payment, claim, refund or withdrawal), whose deadline is the relayer's
     * batch quote lifetime rather than `timeoutSeconds`.
     */
    async quote(
      operation: RelayOperation,
      feePosition: string,
      {
        newRoot = false,
        route = "direct",
      }: { newRoot?: boolean; route?: RelayRoute } = {},
    ): Promise<RelayQuote> {
      if (!RELAY_OPERATIONS.includes(operation))
        throw new Error(`The relayer does not submit ${operation}`);
      const batch = route === "batch";
      if (batch && !RELAY_BATCH_OPERATIONS.includes(operation))
        throw new Error(`The relayer does not batch ${operation}`);
      const quote = await post<RelayQuote>("relay/quote", {
        operation,
        feePosition,
        ...(batch
          ? { route }
          : { timeoutSeconds: options.timeoutSeconds ?? 600 }),
        ...(newRoot ? { newRoot } : {}),
      });
      if (
        BigInt(quote.chainId) !== options.chainId ||
        quote.pool.toLowerCase() !== options.pool.toLowerCase() ||
        quote.operation !== operation ||
        BigInt(quote.feePosition) !== BigInt(feePosition) ||
        quote.sizeClass !== relaySizeClass(operation, route) ||
        Boolean(quote.feeNote) === relayPaysPublicFee(operation) ||
        quote.newRoot !== newRoot ||
        (quote.route ?? "direct") !== route
      )
        throw new Error("The relayer quoted another action");
      return quote;
    },
    /**
     * The relay a wallet proves for under `quote`: its fee, which prices the inline commit when
     * the quote was asked with `newRoot`. A consolidation run first (`next`) is quoted on its
     * own.
     */
    relay(quote: RelayQuote): PositionActionRelay {
      const operation = quote.operation;
      const fee = BigInt(quote.fee);
      const route = quote.route ?? "direct";
      return {
        route,
        quoteId: quote.id,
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
          );
          return { transactionHash: status.transactionHash, status };
        },
        requote: async (newRoot) =>
          client.relay(
            await client.quote(operation, quote.feePosition, {
              newRoot,
              route,
            }),
          ),
        next: async (next, position, { newRoot = false } = {}) =>
          client.relay(await client.quote(next, position, { newRoot })),
      };
    },
    status: async (id: string) =>
      json<RelayStatus>(
        await request(at(`relay/status/${encodeURIComponent(id)}`)),
      ),
    /**
     * Follows a batch slot (`quote.id`) until it is final (`isFinalBatchSlot`), reporting each
     * state it sees to `onStatus`. Polls every `pollMilliseconds` (5,000); `signal` stops it with
     * its reason. A failed poll is tried again at the next interval.
     */
    async followBatch(
      id: string,
      {
        pollMilliseconds = 5000,
        signal,
        onStatus,
      }: {
        pollMilliseconds?: number;
        signal?: AbortSignal;
        onStatus?: (status: RelayStatus) => void;
      } = {},
    ): Promise<RelayStatus> {
      let last: string | undefined;
      for (;;) {
        signal?.throwIfAborted();
        const status = await client.status(id).catch((error: unknown) => {
          // A slot the relayer no longer knows is final for it; other errors are retried.
          if (error instanceof RelayerError && error.httpStatus === 404)
            throw error;
          return undefined;
        });
        if (status && status.state !== last) {
          last = status.state;
          onStatus?.(status);
        }
        if (status && isFinalBatchSlot(status.state)) return status;
        await pause(pollMilliseconds, [signal]);
      }
    },
    memos: httpMemoStore(options.url, request),
  };
  return client;
}
