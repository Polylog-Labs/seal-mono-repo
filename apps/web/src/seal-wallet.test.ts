import { afterEach, expect, it, vi } from "vitest";
import deployment from "../test-support/fork-deployment";
import relayInfo from "../../../scripts/tests/fixtures/relayer-wire/hash-based/info.json";
import transferQuote from "../../../scripts/tests/fixtures/relayer-wire/hash-based/quote-transfer.json";
import { IDBFactory } from "fake-indexeddb";
import {
  RateLimitedError,
  emptyPositionWalletState,
  type PositionWalletState,
} from "@seal-pool/sdk/stark";
import { readRelayQuote, RelayerDownError, viaRelayer } from "./errors";
import { initializeAccountStorage } from "./account-storage";
import {
  depositDomainsOf,
  fundsRelay,
  memoStoreFor,
  readMemosAgainOnNewRelayer,
  walletMemoStore,
} from "./seal-wallet";
import type { Config } from "./types";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("retries one transient unsigned quote, never a submission or a refusal", async () => {
  vi.useFakeTimers();
  for (const error of [
    new DOMException("Deadline reached", "TimeoutError"),
    new TypeError("Failed to fetch"),
    Object.assign(new Error("Bad gateway"), { httpStatus: 502 }),
    Object.assign(new Error("Unavailable"), { status: 503 }),
    Object.assign(new Error("Quote unavailable"), { httpStatus: 422 }),
  ]) {
    const read = vi
      .fn()
      .mockRejectedValueOnce(error)
      .mockResolvedValue("fresh");
    const pending = readRelayQuote(read);
    await vi.advanceTimersByTimeAsync(500);
    await expect(pending).resolves.toBe("fresh");
    expect(read).toHaveBeenCalledTimes(2);
  }
  const gateway = Object.assign(new Error("Gateway timeout"), { status: 504 });
  const offline = vi.fn().mockRejectedValue(gateway);
  const failed = expect(readRelayQuote(offline)).rejects.toBeInstanceOf(
    RelayerDownError,
  );
  await vi.advanceTimersByTimeAsync(500);
  await failed;
  expect(offline).toHaveBeenCalledTimes(2);
  const submit = vi.fn().mockRejectedValue(gateway);
  await expect(viaRelayer(submit)).rejects.toBeInstanceOf(RelayerDownError);
  expect(submit).toHaveBeenCalledTimes(1);
  for (const error of [
    new DOMException("Closed", "AbortError"),
    new RateLimitedError(60),
    Object.assign(new Error("Unsupported position"), { httpStatus: 422 }),
    new Error("The relayer quoted another action"),
  ]) {
    const read = vi.fn().mockRejectedValue(error);
    await expect(readRelayQuote(read)).rejects.toBe(error);
    expect(read).toHaveBeenCalledTimes(1);
  }
});

it("a stalled relayer read releases the account and the next refresh can reconnect", async () => {
  const config = { ...deployment, relayerUrl: "https://retry.example.test" };
  const deadlines: AbortController[] = [];
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    expect(ms).toBe(6000);
    const controller = new AbortController();
    deadlines.push(controller);
    return controller.signal;
  });
  let ready = false;
  vi.stubGlobal("fetch", (input: string, init: RequestInit) => {
    if (ready && input.endsWith("/relay/info"))
      return Promise.resolve(
        Response.json({
          stack: "hash-based",
          chainId: String(config.chainId),
          pool: config.sealPool.pool,
        }),
      );
    return new Promise((_resolve, reject) => {
      init.signal!.addEventListener(
        "abort",
        () => reject(init.signal!.reason),
        { once: true },
      );
    });
  });
  const pending = memoStoreFor(config);
  expect(memoStoreFor(config)).toBe(pending);
  deadlines[0].abort();
  await expect(pending).resolves.toBeUndefined();
  ready = true;
  const store = await memoStoreFor(config);
  expect(store).toBeDefined();
  const read = store!.get("0x" + "11".repeat(32));
  expect(deadlines).toHaveLength(3);
  deadlines[2].abort();
  await expect(read).rejects.toMatchObject({ name: "AbortError" });
});

it("a wallet built while the relayer was down reaches its memo store once it is back (#383)", async () => {
  const config = { ...deployment, relayerUrl: "https://down.example.test" };
  let up = false;
  const memo = "0x" + "ab".repeat(40);
  const stored = new Map<string, string>();
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    if (!up) throw new TypeError("Failed to fetch");
    if (input.endsWith("/relay/info"))
      return Response.json({
        stack: "hash-based",
        chainId: String(config.chainId),
        pool: config.sealPool.pool,
      });
    const hash = input.split("/").at(-1)!;
    if (init?.method === "PUT" || init?.method === "POST") {
      stored.set(hash, memo);
      return Response.json({ ok: true });
    }
    if (input.includes("/memos/feed"))
      return Response.json({ entries: [], next: 0, head: 0, hasMore: false });
    return stored.has(hash)
      ? Response.json({ memo: stored.get(hash) })
      : new Response(null, { status: 404 });
  });
  let now = 1_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const store = walletMemoStore(config)!;
  expect(store).toBeDefined();
  // Before: the wallet kept no store for its lifetime, so a payment's memo was never sent.
  await expect(store.get("0x" + "11".repeat(32))).rejects.toThrow(
    "message store can’t be reached",
  );
  // A long read waits for the relayer instead of turning to one request per memo.
  await expect(store.feed!(0, 500)).rejects.toBeInstanceOf(RateLimitedError);
  up = true;
  // Asked again only after a pause.
  await expect(store.get("0x" + "11".repeat(32))).rejects.toThrow(
    "message store can’t be reached",
  );
  now += 15_000;
  await expect(store.get("0x" + "11".repeat(32))).resolves.toBeUndefined();
  await expect(store.feed!(0, 500)).resolves.toMatchObject({ hasMore: false });
  // Every wallet of the page shares it, and what it learned of the feed.
  expect(walletMemoStore({ ...config } as never)).toBe(store);
  expect(walletMemoStore({ ...config, relayerUrl: undefined } as never)).toBe(
    undefined,
  );
});

it("a long relayer throttle cannot block the balance until the next minute", async () => {
  const config = {
    ...deployment,
    relayerUrl: "https://throttled.example.test",
  };
  const request = vi.fn(
    async () =>
      new Response(null, {
        status: 429,
        headers: { "Retry-After": "60" },
      }),
  );
  vi.stubGlobal("fetch", request);
  await expect(memoStoreFor(config)).resolves.toBeUndefined();
  expect(request).toHaveBeenCalledTimes(1);
});

it.each([
  [1, 12_000],
  [8453, 12_000],
  [11155111, 6_000],
])(
  "bounds the fee read on chain %i, including admission",
  async (chainId, ms) => {
    const config = {
      ...deployment,
      chainId,
      relayerUrl: "https://relay.example.test",
      relayerSubmissionKey: relayInfo.body.submissionKey,
    };
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const request = vi.fn(async (url: string) => {
      if (url.endsWith("/relay/info"))
        return Response.json({
          ...relayInfo.body,
          chainId: String(chainId),
          pool: config.sealPool.pool,
        });
      return Response.json({ error: "Unsupported position" }, { status: 422 });
    });
    vi.stubGlobal("fetch", request);
    await expect(
      fundsRelay(
        config,
        "transfer",
        transferQuote.body.feePosition,
        1_800_000_000n,
      ),
    ).rejects.toMatchObject({ httpStatus: 422 });
    expect(request).toHaveBeenCalledTimes(2);
    expect(timeout).toHaveBeenLastCalledWith(ms);
  },
);

it("shares only in-flight relay info and validates a fresh fee after a timeout", async () => {
  const config = {
    ...deployment,
    relayerUrl: "https://relay.example.test",
    relayerSubmissionKey: relayInfo.body.submissionKey,
  };
  const common = {
    pool: config.sealPool.pool,
    chainId: String(config.chainId),
    submissionKey: config.relayerSubmissionKey,
  };
  const time = 1_800_000_000n;
  const quote = {
    ...transferQuote.body,
    ...common,
    deadline: String(time + 600n),
  };
  const request = vi.fn(async (url: string) => {
    if (url.endsWith("/relay/info"))
      return Response.json({ ...relayInfo.body, ...common });
    if (url.endsWith("/relay/quote")) return Response.json(quote);
    throw new Error("Unexpected relay call");
  });
  request.mockImplementationOnce(() => new Promise<Response>(() => {}));
  vi.stubGlobal("fetch", request);
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  const read = () => fundsRelay(config, "transfer", quote.feePosition, time);
  const first = read();
  const other = read();
  expect(request).toHaveBeenCalledTimes(1);
  deadline.abort(new DOMException("Time is up", "TimeoutError"));
  await expect(first).rejects.toBeInstanceOf(RelayerDownError);
  await expect(other).rejects.toBeInstanceOf(RelayerDownError);
  await expect(read()).resolves.toMatchObject({ quoteId: quote.id });
  expect(request).toHaveBeenCalledTimes(3);
  quote.deadline = String(time);
  await expect(read()).rejects.toThrow(/invalid or expired fee/);
  expect(request).toHaveBeenCalledTimes(5);
});

it("another relayer reads every memo again: the last one may never have had some", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  await initializeAccountStorage();
  const session = {
    storageKey: `seal:account:v1:${deployment.chainId}:fork:0x${"ab".repeat(20)}`,
  };
  const saved: number[] = [];
  const open = async (relayerUrl: string, memosScanned: number) => {
    const storage = {
      state: {
        ...emptyPositionWalletState(
          BigInt(deployment.chainId),
          deployment.sealPool.pool,
        ),
        memosScanned,
      },
      save: async (state: PositionWalletState) =>
        void saved.push(state.memosScanned),
    };
    await readMemosAgainOnNewRelayer(
      { ...deployment, relayerUrl },
      session,
      storage,
    );
    return storage.state.memosScanned;
  };
  // The first relayer this device reads for the account: the position stands.
  expect(await open("https://one.example.test", 40)).toBe(40);
  expect(await open("https://one.example.test", 41)).toBe(41);
  // Another one: every memo again, saved before the wallet reads any.
  expect(await open("https://two.example.test", 41)).toBe(0);
  expect(saved).toEqual([0]);
  expect(await open("https://two.example.test", 7)).toBe(7);
  // Back to the first: it may have missed what the second one gave.
  expect(await open("https://one.example.test", 7)).toBe(0);
  expect(saved).toEqual([0, 0]);
});

it("reads deposits with every other deployment that issues deposit addresses", () => {
  const address = (n: number) => "0x" + n.toString(16).padStart(40, "0");
  const at = (chainId: number, factory?: string) =>
    ({
      ...deployment,
      chainId,
      deploymentId: `chain-${chainId}`,
      sealPool: {
        ...deployment.sealPool,
        pool: address(0x5ea1),
        depositAddressFactory: factory,
      },
    }) as unknown as Config;
  const ethereum = at(1, address(0xfac7));
  const base = at(8453, address(0xfac7));
  const without = at(10);
  expect(depositDomainsOf(base, [ethereum, base, without])).toEqual([
    { chainId: 1n, pool: address(0x5ea1) },
  ]);
  expect(depositDomainsOf(ethereum, [ethereum])).toEqual([]);
});
