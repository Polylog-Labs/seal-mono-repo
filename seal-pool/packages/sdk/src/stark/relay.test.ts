import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { satisfiesWork } from "../admission.js";
import {
  FINAL_BATCH_SLOT_STATES,
  RETRY_AFTER_LIMIT_SECONDS,
  RelayerError,
  isFinalBatchSlot,
  relayBatches,
  relayClient,
  retryAfterSeconds,
  retryingFetch,
} from "./relay.js";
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
  const batchQuote = (route?: "batch") => ({
    ...quoteOf(false),
    deadline: "1800003000",
    sizeClass: 196608,
    ...(route ? { route } : {}),
  });

  it("asks with route batch and no timeout, and requotes on the same route", async () => {
    const { request, calls } = scripted([
      () => ok(batchQuote("batch")),
      () => ok({ ...batchQuote("batch"), newRoot: true }),
    ]);
    const relayer = client(request);
    const relay = relayer.relay(
      await relayer.quote("transfer", FEE_POSITION, { route: "batch" }),
    );
    expect(relay).toMatchObject({
      route: "batch",
      quoteId: "ab".repeat(32),
      deadline: 1_800_003_000n,
    });
    const body = JSON.parse(String(calls[0].init?.body));
    expect(body).toEqual({
      operation: "transfer",
      feePosition: FEE_POSITION,
      route: "batch",
    });
    await relay.requote!(true);
    expect(JSON.parse(String(calls[1].init?.body))).toMatchObject({
      route: "batch",
      newRoot: true,
    });
  });

  it("never sends a route for a direct quote", async () => {
    const { request, calls } = scripted([() => ok(quoteOf(false))]);
    const relay = client(request).relay(
      await client(request).quote("transfer", FEE_POSITION),
    );
    expect(relay.route).toBe("direct");
    expect(JSON.parse(String(calls[0].init?.body))).not.toHaveProperty("route");
  });

  it("refuses a quote on another route or size class, and unbatched operations", async () => {
    const answers = [
      batchQuote(),
      { ...batchQuote("batch"), sizeClass: 98304 },
    ];
    for (const answer of answers) {
      const { request } = scripted([() => ok(answer)]);
      await expect(
        client(request).quote("transfer", FEE_POSITION, { route: "batch" }),
      ).rejects.toThrow("The relayer quoted another action");
    }
    const { request: direct } = scripted([() => ok(batchQuote("batch"))]);
    await expect(
      client(direct).quote("transfer", FEE_POSITION),
    ).rejects.toThrow("The relayer quoted another action");
    const { request, calls } = scripted([]);
    await expect(
      client(request).quote("consolidate", FEE_POSITION, { route: "batch" }),
    ).rejects.toThrow("The relayer does not batch consolidate");
    expect(calls).toHaveLength(0);
  });

  it("reads the batch capability from /relay/info", () => {
    const batch = {
      slots: 16,
      quoteSeconds: 3600,
      margin: 0.1,
      operations: ["transfer", "withdraw"],
    };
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
