import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, concatBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { memoHash } from "./memo.js";
import { satisfiesWork } from "../admission.js";
import {
  FINAL_BATCH_SLOT_STATES,
  RETRY_AFTER_LIMIT_SECONDS,
  RelayerError,
  batchQuote,
  isFinalBatchSlot,
  memoryMemoStore,
  readRelayBatchInfo,
  relayBatches,
  relayClient,
  validateRelayBatchState,
  retryAfterSeconds,
  retryingFetch,
} from "./relay.js";
import { xwingPublicKey } from "../xwing.js";
import {
  BATCH_TAG,
  MAX_RELAY_BATCH_PROOF_BYTES,
  frameRelaySubmission,
  relaySizeClass,
  relaySubmission,
} from "./relayEnvelope.js";

const CHAIN = 1n;
const POOL = "0x00000000000000000000000000000000000000a1";
const info = {
  stack: "hash-based",
  chainId: "1",
  pool: POOL,
  relayer: "0x00000000000000000000000000000000000000b2",
  submissionKey: "0x",
  operations: ["transfer", "withdraw", "consolidate"],
};
const FEE_POSITION = "0x" + "11".padStart(64, "0");
const quoteOf = (newRoot: boolean, fee = "250000") => ({
  id: "ab".repeat(32),
  operation: "transfer",
  chainId: "1",
  pool: POOL,
  relayer: info.relayer,
  feePosition: FEE_POSITION,
  fee,
  feeNote: { pre: "0x" + "22".repeat(32) },
  newRoot,
  deadline: "1800000600",
  sizeClass: 98304,
  transport: "private-queue",
  submissionKey: "0x",
  networkCost: {},
  signature: "0x",
});
const tooMany = (retryAfter?: string) =>
  new Response(JSON.stringify({ error: "Try again later" }), {
    status: 429,
    headers: retryAfter ? { "retry-after": retryAfter } : {},
  });
const ok = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

/** A fetch that answers from `replies` in turn and records each request. */
function scripted(replies: (() => Response)[]) {
  const calls: { url: string; init?: RequestInit; at: number }[] = [];
  const request = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init, at: Date.now() });
    const reply = replies.shift();
    if (!reply) throw new Error("No more replies");
    return reply();
  }) as typeof fetch;
  return { request, calls };
}

describe("Retry-After", () => {
  it("reads delay seconds and HTTP dates", () => {
    const now = Date.parse("2026-12-08T12:00:00Z");
    expect(retryAfterSeconds("15", now)).toBe(15);
    expect(retryAfterSeconds(" 0 ", now)).toBe(0);
    expect(retryAfterSeconds("Tue, 08 Dec 2026 12:00:20 GMT", now)).toBe(20);
    expect(retryAfterSeconds("Tue, 08 Dec 2026 11:59:00 GMT", now)).toBe(0);
    expect(retryAfterSeconds(null, now)).toBeUndefined();
    expect(retryAfterSeconds("", now)).toBeUndefined();
    expect(retryAfterSeconds("-3", now)).toBeUndefined();
    expect(retryAfterSeconds("1.5", now)).toBeUndefined();
    expect(retryAfterSeconds("soon", now)).toBeUndefined();
  });
});

it.each(["info", "direct", "batch"] as const)(
  "bounds a stuck %s response body even if the transport ignores abort",
  async (phase) => {
    const stop = new AbortController();
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValue(stop.signal);
    try {
      let reading!: () => void;
      const started = new Promise<void>((resolve) => (reading = resolve));
      const client = relayClient({
        url: "http://relayer.test",
        chainId: CHAIN,
        pool: POOL,
        quoteTimeoutMs: 6000,
        fetch: async (_, init) => {
          expect(init?.signal).toBe(stop.signal);
          const response = ok({});
          response.json = () => {
            reading();
            return new Promise(() => {});
          };
          return response;
        },
      });
      const pending =
        phase === "info"
          ? client.info()
          : phase === "batch"
            ? client.batchQuotes("transfer", FEE_POSITION)
            : client.quote("transfer", FEE_POSITION);
      await started;
      expect(timeout).toHaveBeenCalledWith(6000);
      stop.abort(new DOMException("Fee read expired", "TimeoutError"));
      await expect(pending).rejects.toMatchObject({ name: "TimeoutError" });
    } finally {
      timeout.mockRestore();
    }
  },
);

it("rejects an unsupported operation before requesting a quote", async () => {
  const { request, calls } = scripted([]);
  const client = relayClient({
    url: "http://relayer.test",
    chainId: CHAIN,
    pool: POOL,
    fetch: request,
  });
  // @ts-expect-error JavaScript callers can pass an operation outside RelayOperation.
  await expect(client.quote("rfq", FEE_POSITION)).rejects.toThrow(
    "The relayer does not submit rfq",
  );
  expect(calls).toHaveLength(0);
});

describe("a relay client on a 429", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits out Retry-After and sends the same request again", async () => {
    const { request, calls } = scripted([
      () => tooMany("15"),
      () => ok(quoteOf(false)),
    ]);
    const client = relayClient({
      url: "http://relayer.test",
      chainId: CHAIN,
      pool: POOL,
      fetch: request,
    });
    const quoted = client.quote("transfer", FEE_POSITION);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(250);
    await expect(quoted).resolves.toMatchObject({ fee: "250000" });
    expect(calls).toHaveLength(2);
    expect(calls[1].at - calls[0].at).toBeGreaterThanOrEqual(15_000);
    expect(calls[1].url).toBe(calls[0].url);
    expect(calls[1].init?.body).toBe(calls[0].init?.body);
    expect(calls[1].init?.method).toBe("POST");
  });

  it("cancels a fee retry while leaving status reads untouched", async () => {
    const { request, calls } = scripted([
      () => tooMany("15"),
      () => ok({ state: "broadcast" }),
    ]);
    const stop = new AbortController();
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValue(stop.signal);
    try {
      const client = relayClient({
        url: "http://relayer.test",
        chainId: CHAIN,
        pool: POOL,
        quoteTimeoutMs: 6000,
        fetch: request,
      });
      const quoted = client.quote("transfer", FEE_POSITION);
      await vi.advanceTimersByTimeAsync(6000);
      stop.abort(new DOMException("Expired", "TimeoutError"));
      await expect(quoted).rejects.toMatchObject({ name: "TimeoutError" });
      await vi.advanceTimersByTimeAsync(16_000);
      expect(calls).toHaveLength(1);
      await expect(client.status("q1")).resolves.toMatchObject({
        state: "broadcast",
      });
      expect(calls[1].init?.signal).toBeUndefined();
      expect(timeout).toHaveBeenCalledTimes(1);
    } finally {
      timeout.mockRestore();
    }
  });

  it("reads an HTTP date", async () => {
    vi.setSystemTime(Date.parse("2026-12-08T12:00:00Z"));
    const { request, calls } = scripted([
      () => tooMany("Tue, 08 Dec 2026 12:00:03 GMT"),
      () => ok(info),
    ]);
    const client = relayClient({
      url: "http://relayer.test",
      chainId: CHAIN,
      pool: POOL,
      fetch: request,
    });
    const read = client.info();
    await vi.advanceTimersByTimeAsync(3_250);
    await expect(read).resolves.toMatchObject({ stack: "hash-based" });
    expect(calls).toHaveLength(2);
  });

  it("gives up past the limit, with the relayer's refusal", async () => {
    const { request, calls } = scripted([
      () => tooMany("15"),
      () => tooMany("15"),
      () => tooMany("15"),
    ]);
    const client = relayClient({
      url: "http://relayer.test",
      chainId: CHAIN,
      pool: POOL,
      fetch: request,
      retryAfterLimitSeconds: 30,
    });
    const status = client.status("q1");
    const settled = expect(status).rejects.toThrow("Try again later");
    await vi.advanceTimersByTimeAsync(31_000);
    await settled;
    // 15 + 15 is the limit: the third refusal would need 45 s in all.
    expect(calls).toHaveLength(3);
  });

  it("does not wait for a Retry-After longer than the limit", async () => {
    const { request, calls } = scripted([
      () => tooMany(String(RETRY_AFTER_LIMIT_SECONDS + 1)),
    ]);
    const client = relayClient({
      url: "http://relayer.test",
      chainId: CHAIN,
      pool: POOL,
      fetch: request,
    });
    await expect(client.status("q1")).rejects.toThrow("Try again later");
    expect(calls).toHaveLength(1);
  });

  it("counts a Retry-After of 0 as a second toward the limit", async () => {
    const { request, calls } = scripted(
      Array.from({ length: 10 }, () => () => tooMany("0")),
    );
    const patient = retryingFetch(request, { limitSeconds: 3 });
    const read = patient("http://relayer.test/relay/info");
    await vi.advanceTimersByTimeAsync(2_000);
    expect((await read).status).toBe(429);
    expect(calls).toHaveLength(4);
  });

  it("returns a 429 without Retry-After as it is", async () => {
    const { request, calls } = scripted([() => tooMany()]);
    const patient = retryingFetch(request);
    const response = await patient("http://relayer.test/relay/info");
    expect(response.status).toBe(429);
    expect(calls).toHaveLength(1);
  });

  it("stops waiting when its signal aborts", async () => {
    const { request, calls } = scripted([() => tooMany("15"), () => ok(info)]);
    const stop = new AbortController();
    const client = relayClient({
      url: "http://relayer.test",
      chainId: CHAIN,
      pool: POOL,
      fetch: request,
      signal: stop.signal,
    });
    const read = client.info();
    const settled = expect(read).rejects.toThrow("left");
    await vi.advanceTimersByTimeAsync(5_000);
    stop.abort(new Error("left"));
    await settled;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(calls).toHaveLength(1);
  });

  it("stops waiting when the request's own signal aborts", async () => {
    const { request, calls } = scripted([() => tooMany("15"), () => ok(info)]);
    const stop = new AbortController();
    const patient = retryingFetch(request);
    const read = patient("http://relayer.test/relay/info", {
      signal: stop.signal,
    });
    const settled = expect(read).rejects.toThrow("left");
    await vi.advanceTimersByTimeAsync(1_000);
    stop.abort(new Error("left"));
    await settled;
    expect(calls).toHaveLength(1);
  });

  it("waits out a cooldown on a memo write too", async () => {
    const { request, calls } = scripted([
      () => tooMany("2"),
      () => new Response("{}", { status: 201 }),
    ]);
    const client = relayClient({
      url: "http://relayer.test",
      chainId: CHAIN,
      pool: POOL,
      fetch: request,
    });
    const put = client.memos.put(`0x${"00".repeat(1502)}`);
    await vi.advanceTimersByTimeAsync(2_250);
    await expect(put).resolves.toBeUndefined();
    expect(calls).toHaveLength(2);
    expect(calls[1].init?.method).toBe("PUT");
  });
});

describe("a memo write", () => {
  it("retrieves the same bytes after a duplicate delivery", async () => {
    const store = memoryMemoStore();
    const memo = "0x" + "Ab".repeat(1502);
    const hash = memoHash(memo);
    expect(await store.get(hash)).toBeUndefined();
    await store.put(memo);
    await store.put(memo.toLowerCase());
    expect(store.size()).toBe(1);
    expect(await store.get(hash.toUpperCase())).toBe(memo.toLowerCase());
  });

  it("carries the relayer's admission work over the memo's own bytes", async () => {
    const memo = `0x02${"ab".repeat(1501)}`;
    const token = `${Math.floor(Date.now() / 1000) + 600}.${"cd".repeat(32)}`;
    const difficulty = 4;
    const { request, calls } = scripted([
      () =>
        new Response(
          JSON.stringify({
            admission: {
              token,
              difficulty,
              expiresAt: Math.floor(Date.now() / 1000) + 600,
            },
          }),
          { status: 428, headers: { "content-type": "application/json" } },
        ),
      () => new Response("{}", { status: 201 }),
    ]);
    const client = relayClient({
      url: "http://relayer.test",
      chainId: CHAIN,
      pool: POOL,
      fetch: request,
    });
    await client.memos.put(memo);
    expect(calls).toHaveLength(2);
    const work = new Headers(calls[1].init?.headers).get("x-seal-work")!;
    const [, nonce] = work.split(/:(?=[^:]*$)/);
    const path = new URL(calls[1].url).pathname;
    const body = calls[1].init?.body as Uint8Array;
    // The relayer hashes the raw body: the memo's 1,502 bytes.
    expect(body).toHaveLength(1502);
    const digest = sha256(
      concatBytes(
        utf8ToBytes(`seal.admission:${token}:${path}:`),
        sha256(body),
        utf8ToBytes(`:${nonce}`),
      ),
    );
    expect(satisfiesWork(digest, difficulty)).toBe(true);
  });
});

describe("a relay client pricing the inline commit", () => {
  const client = (request: typeof fetch) =>
    relayClient({
      url: "http://relayer.test",
      chainId: CHAIN,
      pool: POOL,
      fetch: request,
    });

  it("asks with newRoot only for notes no committed root holds, and keeps one fee", async () => {
    const { request, calls } = scripted([
      () => ok(quoteOf(false)),
      () => ok(quoteOf(true, "310000")),
    ]);
    const relayer = client(request);
    const plain = relayer.relay(await relayer.quote("transfer", FEE_POSITION));
    expect(plain).toMatchObject({ newRoot: false, fee: { shares: 250_000n } });
    const fresh = await plain.requote!(true);
    expect(fresh).toMatchObject({ newRoot: true, fee: { shares: 310_000n } });
    expect(JSON.parse(String(calls[0].init?.body))).not.toHaveProperty(
      "newRoot",
    );
    expect(JSON.parse(String(calls[1].init?.body))).toMatchObject({
      operation: "transfer",
      newRoot: true,
    });
  });

  it("requires a fresh review if the executor or submission key changes while repricing", async () => {
    for (const change of [
      { relayer: POOL },
      { submissionKey: "0x12" },
      { transport: "unrecognized" },
    ]) {
      const { request } = scripted([
        () => ok(quoteOf(false)),
        () => ok({ ...quoteOf(true), ...change }),
      ]);
      const provider = client(request);
      const relay = provider.relay(
        await provider.quote("transfer", FEE_POSITION),
      );
      await expect(relay.requote!(true)).rejects.toThrow(/relayer/i);
    }
  });

  it("checks the deployment before accepting relay capabilities", async () => {
    for (const mismatch of [
      { stack: "other" },
      { chainId: "11155111" },
      { pool: info.relayer },
    ]) {
      const { request } = scripted([() => ok({ ...info, ...mismatch })]);
      await expect(client(request).info()).rejects.toThrow(
        "This relayer serves another pool",
      );
    }
  });

  it("quotes the next action against its own position and current root", async () => {
    const position = "0x" + "12".padStart(64, "0");
    const next = {
      ...quoteOf(true, "360000"),
      id: "cd".repeat(32),
      feePosition: position,
    };
    const { request, calls } = scripted([
      () => ok(quoteOf(false)),
      () => ok(next),
    ]);
    const source = client(request);
    const first = source.relay(await source.quote("transfer", FEE_POSITION));
    const second = await first.next!("transfer", position, { newRoot: true });
    expect(second).toMatchObject({
      quoteId: next.id,
      feePosition: position,
      fee: { shares: 360000n },
      newRoot: true,
    });
    expect(JSON.parse(String(calls[1].init?.body))).toMatchObject({
      operation: "transfer",
      feePosition: position,
      newRoot: true,
    });
    expect(first.quoteId).toBe(quoteOf(false).id);
  });

  it("refuses a quote whose id the account can't keep with the action (#383)", async () => {
    for (const id of ["q".repeat(201), "", "a b", 42, undefined]) {
      const { request } = scripted([() => ok({ ...quoteOf(false), id })]);
      await expect(
        client(request).quote("transfer", FEE_POSITION),
      ).rejects.toThrow("The relayer's quote has no valid id");
    }
    const { request } = scripted([() => ok(quoteOf(false))]);
    await expect(
      client(request).quote("transfer", FEE_POSITION),
    ).resolves.toMatchObject({ id: "ab".repeat(32) });
  });

  it("refuses a quote that prices another case", async () => {
    const { request } = scripted([() => ok(quoteOf(false))]);
    await expect(
      client(request).quote("transfer", FEE_POSITION, { newRoot: true }),
    ).rejects.toThrow("The relayer quoted another action");
  });

  it("carries a refused simulation's contract error", async () => {
    const { request } = scripted([
      () =>
        new Response(
          JSON.stringify({ error: "simulation_failed", reason: "UnknownRoot" }),
          { status: 422 },
        ),
    ]);
    const refused = await client(request)
      .quote("transfer", FEE_POSITION)
      .catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(RelayerError);
    expect(refused).toMatchObject({
      httpStatus: 422,
      message: "simulation_failed",
      reason: "UnknownRoot",
    });
  });
});

describe("a relay client on the batch route", () => {
  const client = (request: typeof fetch) =>
    relayClient({
      url: "http://relayer.test",
      chainId: CHAIN,
      pool: POOL,
      fetch: request,
    });
  const slotQuote = (route?: "batch", tier: number | null = 8) => ({
    ...quoteOf(false),
    deadline: "1800003000",
    sizeClass: 196608,
    ...(route ? { route } : {}),
    ...(route && tier !== null ? { tier } : {}),
  });
  /** The relayer's batch answer: every tier at every wait, each its own quote. */
  const grid = (newRoot = false) => ({
    quotes: [4, 8, 16].flatMap((tier, t) =>
      [3600, 14400, 43200].map((window, w) => ({
        window,
        quote: {
          ...slotQuote("batch", tier),
          id: `${t}${w}`.padEnd(64, "0"),
          fee: String(1000 * (16 / tier) + (newRoot ? 1 : 0)),
          deadline: String(1_800_000_000 + window),
          newRoot,
        },
      })),
    ),
  });

  it("checks the selected batch replacement against the original recipient", async () => {
    const replacements = grid(true);
    const selected = replacements.quotes.find(
      ({ window, quote }) => window === 3600 && quote.tier === 16,
    )!;
    selected.quote.submissionKey = "0x12";
    const { request } = scripted([() => ok(grid()), () => ok(replacements)]);
    const provider = client(request);
    const slots = await provider.batchQuotes("transfer", FEE_POSITION);
    const relay = provider.relay(batchQuote(slots, 16, 43200)!, {
      timeoutSeconds: 43200,
    });
    await expect(relay.requote!(true)).rejects.toThrow(/relayer/i);
  });

  it("asks once for every slot, naming no tier or wait, and requotes the same tier on the same route", async () => {
    const { request, calls } = scripted([
      () => ok(grid()),
      () => ok(grid(true)),
    ]);
    const relayer = client(request);
    const quotes = await relayer.batchQuotes("transfer", FEE_POSITION);
    expect(quotes).toHaveLength(9);
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      operation: "transfer",
      feePosition: FEE_POSITION,
      route: "batch",
    });
    const quote = batchQuote(quotes, 16, 43200)!;
    expect(quote).toMatchObject({ tier: 16, fee: "1000" });
    expect(batchQuote(quotes, 4, 3600)).toMatchObject({ tier: 4, fee: "4000" });
    const relay = relayer.relay(quote, { timeoutSeconds: 43200 });
    expect(relay).toMatchObject({
      route: "batch",
      tier: 16,
      timeoutSeconds: 43200,
      quoteId: quote.id,
      deadline: 1_800_043_200n,
    });
    // Over the current root, the same tier for an hour at most.
    const again = await relay.requote!(true);
    expect(JSON.parse(String(calls[1].init?.body))).toEqual({
      operation: "transfer",
      feePosition: FEE_POSITION,
      route: "batch",
      newRoot: true,
    });
    expect(again).toMatchObject({
      tier: 16,
      timeoutSeconds: 3600,
      newRoot: true,
      deadline: 1_800_003_600n,
      fee: { shares: 1001n },
    });
    expect(calls).toHaveLength(2);
  });

  it("does not move a payment to a different tier when its one-hour slot disappears", async () => {
    const remaining = grid(true).quotes.filter(
      ({ quote, window }) => quote.tier !== 16 || window !== 3600,
    );
    const { request, calls } = scripted([
      () => ok(grid()),
      () => ok({ quotes: remaining }),
    ]);
    const source = client(request);
    const quotes = await source.batchQuotes("transfer", FEE_POSITION);
    const relay = source.relay(batchQuote(quotes, 16, 14400)!, {
      timeoutSeconds: 14400,
    });
    await expect(relay.requote!(true)).rejects.toThrow(
      "The relayer no longer offers this batch slot",
    );
    expect(calls).toHaveLength(2);
    expect(relay).toMatchObject({ tier: 16, timeoutSeconds: 14400 });
  });

  it("refuses an answer with a slot for another action, a tier or wait it doesn't offer, or one slot twice", async () => {
    const good = grid().quotes;
    const answers = [
      {},
      { quotes: [] },
      slotQuote("batch"),
      { quotes: [...good, good[0]] },
      { quotes: [{ ...good[0], window: 600 }] },
      { quotes: [{ ...good[0], quote: slotQuote("batch", 2) }] },
      { quotes: [{ ...good[0], quote: slotQuote("batch", null) }] },
      { quotes: [{ ...good[0], quote: slotQuote() }] },
      {
        quotes: [{ ...good[0], quote: { ...good[0].quote, sizeClass: 98304 } }],
      },
      { quotes: [{ ...good[0], quote: { ...good[0].quote, newRoot: true } }] },
    ];
    for (const answer of answers) {
      const { request } = scripted([() => ok(answer)]);
      await expect(
        client(request).batchQuotes("transfer", FEE_POSITION),
      ).rejects.toThrow(/The relayer quoted (another action|no batch slot)/);
    }
    const { request, calls } = scripted([]);
    await expect(
      client(request).batchQuotes("consolidate", FEE_POSITION),
    ).rejects.toThrow("The relayer does not batch consolidate");
    expect(calls).toHaveLength(0);
  });

  it("fails a submission the relayer answers as invalid", async () => {
    const proof = {
      method: "batch",
      proof: "0x" + "11".repeat(64),
      publicValues: "0x" + "22".repeat(32),
      recipient: POOL,
      relayer: info.relayer,
      fee: "0",
      actionHash: BATCH_TAG,
      memoHash: "0x" + "44".repeat(32),
      hint: "0x" + "55".repeat(32),
      expiry: 1_800_003_600,
    };
    for (const [refusal, message] of [
      [
        { reason: "payout_refused", message: "This recipient cannot take ETH" },
        "This recipient cannot take ETH",
      ],
      [{ reason: "root_fee_unpaid" }, "The relayer refused this action"],
    ] as const) {
      const quotes = grid();
      const key = xwingPublicKey(new Uint8Array(32).fill(1), "submission");
      for (const { quote } of quotes.quotes)
        quote.submissionKey = "0x" + bytesToHex(key);
      const { request } = scripted([
        () => ok(quotes),
        () => ok({ state: "invalid", route: "batch", ...refusal }),
      ]);
      const relayer = client(request);
      const relay = relayer.relay(
        batchQuote(
          await relayer.batchQuotes("transfer", FEE_POSITION),
          8,
          3600,
        )!,
        { timeoutSeconds: 3600 },
      );
      await expect(
        relay.submit("transfer", proof as never, "0x" + "07".repeat(1502)),
      ).rejects.toMatchObject({
        name: "RelayerError",
        httpStatus: 422,
        reason: refusal.reason,
        message,
      });
    }
  });

  it("never sends a route for a direct quote, and refuses a batch quote there", async () => {
    const { request, calls } = scripted([() => ok(quoteOf(false))]);
    const relay = client(request).relay(
      await client(request).quote("transfer", FEE_POSITION),
    );
    expect(relay.route).toBe("direct");
    const body = JSON.parse(String(calls[0].init?.body));
    expect(body).not.toHaveProperty("route");
    expect(body).not.toHaveProperty("tier");
    for (const answer of [slotQuote("batch"), { ...quoteOf(false), tier: 8 }]) {
      const { request: direct } = scripted([() => ok(answer)]);
      await expect(
        client(direct).quote("transfer", FEE_POSITION),
      ).rejects.toThrow("The relayer quoted another action");
    }
  });

  it("reads the batch capability from /relay/info", async () => {
    const batch = {
      slots: 16,
      operations: ["transfer", "withdraw"],
      tiers: [4, 8, 16],
      defaultTier: 8,
      windows: [3600, 14400, 43200],
    };
    expect(readRelayBatchInfo(batch)).toEqual(batch);
    // The batch signer's address is the relayer's own business: read past, not kept.
    expect(
      readRelayBatchInfo({
        ...batch,
        signer: "0x00000000000000000000000000000000000000c4",
      }),
    ).toEqual(batch);
    for (const broken of [
      { ...batch, tiers: [8, 4] },
      { ...batch, tiers: [3, 8] },
      { ...batch, tiers: [] },
      { ...batch, defaultTier: 16, tiers: [4, 8] },
      { ...batch, windows: [600] },
      { ...batch, windows: undefined },
      { ...batch, operations: ["consolidate"] },
      { ...batch, slots: 17 },
      "yes",
    ])
      expect(readRelayBatchInfo(broken)).toBeUndefined();
    // A section that doesn't hold together offers no batch route, and the rest still reads.
    const { request } = scripted([
      () => ok({ ...info, batch }),
      () => ok({ ...info, batch: { ...batch, defaultTier: 2 } }),
    ]);
    const relayer = client(request);
    expect((await relayer.info()).batch).toEqual(batch);
    const without = await relayer.info();
    expect(without.batch).toBeUndefined();
    expect(without.relayer).toBe(info.relayer);
    expect(relayBatches({ batch } as never, "withdraw")).toBe(true);
    expect(relayBatches({ batch } as never, "consolidate")).toBe(false);
    expect(
      relayBatches(
        { batch: { ...batch, operations: ["transfer"] } } as never,
        "withdraw",
      ),
    ).toBe(false);
    expect(relayBatches({} as never, "transfer")).toBe(false);
  });

  it("stops after a missing slot without polling again", async () => {
    const { request, calls } = scripted([
      () => new Response('{"message":"missing slot"}', { status: 404 }),
      () => ok({ state: "settled" }),
    ]);
    await expect(
      client(request).followBatch("missing", { pollMilliseconds: 1 }),
    ).rejects.toMatchObject({ httpStatus: 404, message: "missing slot" });
    expect(calls).toHaveLength(1);
  });

  it("does not report a final reply received after the caller stopped following", async () => {
    const stop = new AbortController();
    const { request, calls } = scripted([() => ok({ state: "released" })]);
    const onStatus = vi.fn();
    const read = client(request).followBatch("slot", {
      signal: stop.signal,
      onStatus,
    });
    stop.abort(new Error("account closed"));
    await expect(read).rejects.toBe(stop.signal.reason);
    expect(onStatus).not.toHaveBeenCalled();
    expect(calls[0].init?.signal?.aborted).toBe(true);
  });

  it("can stop one stalled status read without cancelling another slot", async () => {
    const session = new AbortController();
    const first = new AbortController();
    const second = new AbortController();
    const signals: (AbortSignal | null | undefined)[] = [];
    const relayer = relayClient({
      url: "http://relayer.test",
      chainId: CHAIN,
      pool: POOL,
      signal: session.signal,
      fetch: async (_url, init) => {
        signals.push(init?.signal);
        return new Promise<Response>(() => {});
      },
    });
    const a = relayer.followBatch("a", { signal: first.signal });
    const b = relayer.followBatch("b", { signal: second.signal });
    first.abort(new Error("left one slot"));
    await expect(a).rejects.toBe(first.signal.reason);
    expect(signals.map((s) => s?.aborted)).toEqual([true, false]);
    session.abort(new Error("closed the wallet"));
    await expect(b).rejects.toBe(session.signal.reason);
    expect(signals[1]?.aborted).toBe(true);
    expect(second.signal.aborted).toBe(false);
  });

  it("stops a batch Retry-After before the next status request", async () => {
    vi.useFakeTimers();
    try {
      const { request, calls } = scripted([
        () => tooMany("15"),
        () => ok({ state: "settled" }),
      ]);
      const stop = new AbortController();
      const failed = vi.fn();
      void client(request)
        .followBatch("slot", { signal: stop.signal })
        .catch(failed);
      await vi.advanceTimersByTimeAsync(1000);
      stop.abort(new Error("left batch"));
      await vi.advanceTimersByTimeAsync(0);
      expect(failed).toHaveBeenCalledExactlyOnceWith(stop.signal.reason);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(calls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("respects cancellation from the last progress callback", async () => {
    const stop = new AbortController();
    const { request } = scripted([() => ok({ state: "settled" })]);
    const followed = client(request).followBatch("slot", {
      signal: stop.signal,
      onStatus: () => stop.abort(new Error("wallet closed")),
    });
    await expect(followed).rejects.toThrow("wallet closed");
  });

  it("follows a slot to a final state, reporting each new state once", async () => {
    vi.useFakeTimers();
    try {
      const { request, calls } = scripted([
        () => ok({ state: "queued" }),
        () => ok({ state: "queued" }),
        () => new Response("{}", { status: 503 }),
        () => ok({ state: "aggregating" }),
        () => ok({ state: "skipped", reason: "NullifierSpent" }),
      ]);
      const seen: string[] = [];
      const followed = client(request).followBatch("ab".repeat(32), {
        pollMilliseconds: 1000,
        onStatus: (s) => seen.push(s.state),
      });
      await vi.advanceTimersByTimeAsync(5000);
      await expect(followed).resolves.toEqual({
        state: "skipped",
        reason: "NullifierSpent",
      });
      expect(seen).toEqual(["queued", "aggregating", "skipped"]);
      expect(calls).toHaveLength(5);
      expect(calls[0].url).toBe(
        `http://relayer.test/relay/status/${"ab".repeat(32)}`,
      );
      expect(FINAL_BATCH_SLOT_STATES).toEqual([
        "settled",
        "skipped",
        "released",
        "expired",
      ]);
      expect(isFinalBatchSlot("settling")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a batch submission", () => {
  const slot = (actionHash = BATCH_TAG) => ({
    method: "batch" as const,
    proof: `0x${"07".repeat(95_276)}`,
    publicValues: Array.from({ length: 76 }, (_, i) => i),
    relayer: quoteOf(false).relayer,
    recipient: "0x0000000000000000000000000000000000000000",
    fee: "0",
    actionHash,
    memoHash: "0x" + "33".repeat(32),
    hint: "0x" + "44".repeat(32),
    expiry: 1800003000,
  });
  const quote = {
    ...quoteOf(false),
    deadline: "1800003000",
    sizeClass: 196608 as const,
    route: "batch" as const,
  };
  const memo = `0x02${"55".repeat(1501)}`;

  it("carries the slot's ClientProof bytes as a transact action in the large frame", () => {
    expect(BATCH_TAG).toBe(
      `0x${Buffer.from("seal/batch").toString("hex").padEnd(64, "0")}`,
    );
    expect(relaySizeClass("transfer", "batch")).toBe(196_608);
    expect(relaySizeClass("transfer")).toBe(98_304);
    const { submission, attachments } = relaySubmission(quote as never, [
      { proof: slot() as never, memo },
    ]);
    expect(submission.request.actions[0]).toMatchObject({
      kind: "transact",
      actionHash: BATCH_TAG,
      proof: 0,
      memo: 1,
    });
    expect(attachments[0]).toHaveLength(95_276);
    expect(frameRelaySubmission(submission, attachments)).toHaveLength(196_608);
  });

  it("refuses a slot on a direct quote, a direct proof on a batch quote and another tag", () => {
    const direct = { ...quoteOf(false), deadline: "1800003000" };
    expect(() =>
      relaySubmission(direct as never, [{ proof: slot() as never, memo }]),
    ).toThrow("A batch slot needs a batch quote");
    expect(() =>
      relaySubmission(quote as never, [
        {
          proof: { ...slot(), method: "transact", calldata: "0x" } as never,
          memo,
        },
      ]),
    ).toThrow("A batch quote carries a batch slot");
    expect(() =>
      relaySubmission(quote as never, [
        { proof: slot("0x" + "00".repeat(32)) as never, memo },
      ]),
    ).toThrow("A batch slot binds the batch tag");
    expect(() =>
      relaySubmission(quote as never, [
        {
          proof: {
            ...slot(),
            proof: `0x${"07".repeat(MAX_RELAY_BATCH_PROOF_BYTES + 1)}`,
          } as never,
          memo,
        },
      ]),
    ).toThrow("The proof is too large to relay");
  });
});

describe("the relayer's batch queue (GET /relay/batch)", () => {
  const live = () => ({
    enabled: true,
    operations: ["transfer", "withdraw"],
    slots: 16,
    tiers: [4, 8, 16],
    defaultTier: 8,
    windows: [3600, 14400, 43200],
    marginBps: 1000,
    block: 123,
    updatedAt: 1765500000,
    queue: {
      queued: 5,
      oldestWaitSeconds: 1840,
      coverageBps: 6200,
      triggerGasPriceWei: "123",
      toFill: { "4": 0, "8": 3, "16": 11 },
      nextDeadline: 1765503600,
    },
    inFlight: null,
    gas: {
      priceWei: "2000000000",
      baseFeeWei: "1500000000",
      median30dWei: "1800000000",
      hours: 712,
      since: 1762900000,
      source: "ethereum-mainnet",
    },
    forecast: [
      { tier: 8, window: 43200, etaSeconds: 5400, probability: 0.82 },
      { tier: 16, window: 3600, etaSeconds: null, probability: 0 },
    ],
    history: {
      admitted24h: 14,
      settled24h: 11,
      batches24h: 2,
      medianWaitSeconds: 2100,
      lastSettledAt: 1765490000,
      aggregationSeconds: 212,
    },
  });

  it("reads a live queue, its wei amounts as bigints", () => {
    const state = validateRelayBatchState(live());
    expect(state.enabled).toBe(true);
    if (!state.enabled) return;
    expect(state.queue).toEqual({
      queued: 5,
      oldestWaitSeconds: 1840,
      coverageBps: 6200,
      triggerGasPriceWei: 123n,
      toFill: { 4: 0, 8: 3, 16: 11 },
      nextDeadline: 1765503600,
    });
    expect(state.gas.median30dWei).toBe(1_800_000_000n);
    expect(state.forecast[1]).toEqual({
      tier: 16,
      window: 3600,
      etaSeconds: null,
      probability: 0,
    });
    const empty = validateRelayBatchState({
      ...live(),
      queue: {
        queued: 0,
        oldestWaitSeconds: null,
        coverageBps: 0,
        triggerGasPriceWei: null,
        toFill: { "4": 4, "8": null, "16": null },
        nextDeadline: null,
      },
      inFlight: {
        stage: "aggregating",
        slots: 9,
        startedAt: 1765499000,
        etaSeconds: 240,
      },
      gas: { ...live().gas, median30dWei: null, hours: 0, since: null },
    });
    expect(empty.enabled && empty.inFlight?.stage).toBe("aggregating");
    expect(empty.enabled && empty.gas.median30dWei).toBeNull();
  });

  it("reads a route that is off with only its reason and gas", () => {
    expect(validateRelayBatchState({ enabled: false, reason: "off" })).toEqual({
      enabled: false,
      reason: "off",
    });
    expect(
      validateRelayBatchState({ enabled: false, gas: live().gas }),
    ).toMatchObject({ enabled: false, gas: { priceWei: 2_000_000_000n } });
  });

  it("refuses a state that doesn't hold together", () => {
    const broken: unknown[] = [
      null,
      [],
      { enabled: "yes" },
      { enabled: false, reason: 3 },
      { enabled: false, gas: { priceWei: 1 } },
      { ...live(), tiers: [4, 8, 12] },
      { ...live(), defaultTier: 32 },
      { ...live(), windows: [] },
      { ...live(), marginBps: -1 },
      { ...live(), block: 1.5 },
      { ...live(), queue: { ...live().queue, queued: -1 } },
      { ...live(), queue: { ...live().queue, coverageBps: "6200" } },
      { ...live(), queue: { ...live().queue, triggerGasPriceWei: "0x7b" } },
      { ...live(), queue: { ...live().queue, toFill: { "8": -2 } } },
      { ...live(), inFlight: { stage: "waiting", slots: 1, startedAt: 1 } },
      { ...live(), inFlight: { stage: "settling", slots: 17, startedAt: 1 } },
      { ...live(), gas: { ...live().gas, priceWei: "1e9" } },
      { ...live(), gas: { ...live().gas, source: "oracle" } },
      {
        ...live(),
        forecast: [{ tier: 8, window: 3600, etaSeconds: 1, probability: 1.2 }],
      },
      {
        ...live(),
        forecast: [{ tier: 2, window: 3600, etaSeconds: 1, probability: 0.5 }],
      },
      {
        ...live(),
        forecast: [{ tier: 8, window: 600, etaSeconds: 1, probability: 0.5 }],
      },
      { ...live(), forecast: {} },
      { ...live(), history: { ...live().history, batches24h: null } },
      { ...live(), queue: undefined },
    ];
    for (const value of broken)
      expect(() => validateRelayBatchState(value)).toThrow(
        /Invalid relayer batch (state|gas)/,
      );
  });

  it("is read from the relayer and checked", async () => {
    const { request, calls } = scripted([
      () => ok(live()),
      () => ok({ ...live(), forecast: [{ tier: 8 }] }),
    ]);
    const relayer = relayClient({
      url: "http://relayer.test/",
      chainId: CHAIN,
      pool: POOL,
      fetch: request,
    });
    expect((await relayer.batch()).enabled).toBe(true);
    expect(calls[0].url).toBe("http://relayer.test/relay/batch");
    await expect(relayer.batch()).rejects.toThrow(
      "Invalid relayer batch state.",
    );
  });
});
