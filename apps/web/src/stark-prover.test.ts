import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The page side of the STARK prover (stark-prover.ts) against a fake worker that speaks the
// worker's protocol (workers/stark-prover.ts): why a proof runs on one thread, the warm worker,
// the remembered threaded failure, and the stored proving times.

type Message = {
  type: string;
  threads?: number;
  kind?: string;
  maxPages?: number;
  compact?: boolean;
};
class FakeWorker {
  static created: FakeWorker[] = [];
  /** What the worker does with a message; the default loads and proves. */
  static behave: (worker: FakeWorker, message: Message) => void;
  onmessage?: (event: { data: unknown }) => void;
  onerror?: unknown;
  onmessageerror?: unknown;
  messages: Message[] = [];
  terminated = false;
  threads = 1;
  constructor() {
    FakeWorker.created.push(this);
  }
  postMessage(message: Message) {
    this.messages.push(message);
    queueMicrotask(() => FakeWorker.behave(this, message));
  }
  terminate() {
    this.terminated = true;
  }
  emit(data: unknown) {
    if (!this.terminated) this.onmessage?.({ data });
  }
}
const proves = (worker: FakeWorker, message: Message) => {
  if (message.type === "load") {
    worker.threads = message.threads!;
    const build = worker.threads > 1 ? "pkg-threads" : "pkg";
    worker.emit({ phase: "loading", threads: worker.threads, build });
    worker.emit({ phase: "ready", threads: worker.threads, build });
  } else {
    const build = worker.threads > 1 ? "pkg-threads" : "pkg";
    worker.emit({ phase: "proving", threads: worker.threads, build });
    worker.emit({
      result: { proof: "0x01", publicValues: [1] },
      ms: 5,
      memoryBytes: 1,
      threads: worker.threads,
      build,
    });
  }
};

const NativeSharedArrayBuffer = globalThis.SharedArrayBuffer;
let stored: Map<string, string>;
const page = ({
  isolated = true,
  cores = 12,
  sharedMemory = true,
}: { isolated?: boolean; cores?: number; sharedMemory?: boolean } = {}) => {
  vi.stubGlobal("crossOriginIsolated", isolated);
  vi.stubGlobal("navigator", { hardwareConcurrency: cores });
  vi.stubGlobal(
    "SharedArrayBuffer",
    sharedMemory ? NativeSharedArrayBuffer : undefined,
  );
};
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};
/** A fresh module each time: its warm worker and remembered failure are per page. */
async function prover() {
  vi.resetModules();
  return vi.importActual<typeof import("./stark-prover")>("./stark-prover");
}

beforeEach(() => {
  FakeWorker.created = [];
  FakeWorker.behave = proves;
  stored = new Map();
  vi.stubGlobal("Worker", FakeWorker);
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) =>
    setTimeout(callback, 0),
  );
  vi.stubGlobal("cancelAnimationFrame", (handle: number) =>
    clearTimeout(handle),
  );
  vi.stubGlobal("requestIdleCallback", (callback: () => void) =>
    setTimeout(callback, 0),
  );
  vi.stubGlobal("cancelIdleCallback", (handle: number) => clearTimeout(handle));
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  });
  page();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("cancels a proof waiting for helpers without cancelling other callers", async () => {
  const { loadHelpers } = await prover();
  let finish!: (response: Response) => void;
  const download = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const fetch = vi.fn().mockReturnValue(download);
  vi.stubGlobal("fetch", fetch);
  const warm = loadHelpers();
  const controller = new AbortController();
  const preparing = loadHelpers(controller.signal);
  controller.abort();
  await expect(preparing).rejects.toMatchObject({ name: "AbortError" });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(loadHelpers()).toBe(warm);
  finish(new Response(null, { status: 503 }));
  await expect(warm).rejects.toThrow("The prover runtime is unavailable");
  await expect(loadHelpers()).rejects.toThrow(
    "The prover runtime is unavailable",
  );
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("says why a proof runs on one thread", async () => {
  const { starkProverThreading } = await prover();
  page({ isolated: false });
  expect(starkProverThreading()).toEqual({
    threads: 1,
    reason: { code: "not-isolated" },
  });
  page({ sharedMemory: false });
  expect(starkProverThreading()).toEqual({
    threads: 1,
    reason: { code: "no-shared-memory" },
  });
  page({ cores: 3 });
  expect(starkProverThreading()).toEqual({
    threads: 1,
    reason: { code: "few-cores", cores: 3 },
  });
  page({ cores: 4 });
  expect(starkProverThreading()).toEqual({ threads: 2 });
  page({ cores: 12 });
  expect(starkProverThreading()).toEqual({ threads: 8 });
});

it("a page without isolation proves on one thread, reports why and warns once", async () => {
  page({ isolated: false });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const { proveTransact } = await prover();
  const reports: unknown[] = [];
  const proof = await proveTransact("{}", (_, progress) =>
    reports.push(progress),
  );
  expect(proof).toMatchObject({
    threads: 1,
    build: "pkg",
    singleThreadReason: { code: "not-isolated" },
  });
  expect(reports).toHaveLength(4);
  for (const report of reports)
    expect(report).toMatchObject({
      kind: "transact",
      singleThreadReason: { code: "not-isolated" },
      estimatedComputeMs: 12_000,
    });
  await proveTransact("{}");
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0][0]).toContain("not-isolated");
});

it("a warm worker loads ahead and the next proof runs on it", async () => {
  const { proveTransact, warmStarkProver } = await prover();
  const release = warmStarkProver();
  await flush();
  expect(FakeWorker.created).toHaveLength(1);
  const [warm] = FakeWorker.created;
  expect(warm.messages).toEqual([
    expect.objectContaining({ type: "load", threads: 8 }),
  ]);
  // Warming again, while it waits, loads nothing more.
  const again = warmStarkProver();
  await flush();
  expect(FakeWorker.created).toHaveLength(1);
  const reports: { phase: string; threads?: number }[] = [];
  const proof = await proveTransact("{}", (_, progress) =>
    reports.push(progress),
  );
  expect(FakeWorker.created).toHaveLength(1);
  expect(warm.messages.map(({ type }) => type)).toEqual(["load", "prove"]);
  expect(warm.messages[1].compact).toBe(false);
  expect(warm.terminated).toBe(true);
  expect(proof).toMatchObject({ threads: 8, build: "pkg-threads" });
  expect(proof.singleThreadReason).toBeUndefined();
  expect(reports.map(({ phase }) => phase)).toEqual([
    "loading",
    "loading",
    "proving",
    "proving",
  ]);
  // Still held: the next worker warms once the page is idle.
  await vi.waitFor(() => expect(FakeWorker.created).toHaveLength(2));
  release();
  again();
});

it("on iPhone consecutive proofs each use a compact worker, even across idle time", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("navigator", {
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148",
    hardwareConcurrency: 6,
    standalone: true,
  });
  const { proveTransact, warmStarkProver, sharedMemoryPages } = await prover();
  const release = warmStarkProver();
  expect(FakeWorker.created).toHaveLength(0);
  for (const count of [1, 2]) {
    const proof = proveTransact("{}");
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(proof).resolves.toMatchObject({ threads: 4 });
    expect(FakeWorker.created).toHaveLength(count);
    const worker = FakeWorker.created[count - 1];
    expect(worker.messages[0]).toMatchObject({
      type: "load",
      maxPages: 8_192,
    });
    expect(worker.messages[1]).toMatchObject({ type: "prove", compact: true });
    expect(worker.terminated).toBe(true);
  }
  release();
  expect(sharedMemoryPages("batch")).toBe(8_192);
  expect(sharedMemoryPages("consolidate")).toBe(16_384);
  expect(stored.has("seal:prover-shared-memory")).toBe(false);
});

it("keeps compact mode on iPad when shared memory is unavailable", async () => {
  page({ isolated: false });
  vi.stubGlobal("navigator", { platform: "MacIntel", maxTouchPoints: 5 });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const { proveTransact } = await prover();
  await expect(proveTransact("{}")).resolves.toMatchObject({ threads: 1 });
  expect(FakeWorker.created[0].messages[1]).toMatchObject({
    type: "prove",
    compact: true,
  });
});

it("counts the time before the first paint as proving and never allocates a cancelled worker", async () => {
  const { proveTransact } = await prover();
  const { proofRunning } = await import("./proof-activity");
  const controller = new AbortController();
  const proof = proveTransact("{}", undefined, controller.signal);
  const busy = proofRunning();
  controller.abort();
  await expect(proof).rejects.toMatchObject({ name: "AbortError" });
  expect(busy).toBe(true);
  expect(proofRunning()).toBe(false);
  expect(FakeWorker.created).toHaveLength(0);
});

it("the last page to let go terminates the unused warm worker after a grace", async () => {
  vi.useFakeTimers();
  const { warmStarkProver } = await prover();
  const release = warmStarkProver();
  await flush();
  const [warm] = FakeWorker.created;
  release();
  // Moving to another page that proves reuses it.
  await vi.advanceTimersByTimeAsync(5_000);
  const next = warmStarkProver();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(warm.terminated).toBe(false);
  expect(FakeWorker.created).toHaveLength(1);
  next();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(warm.terminated).toBe(true);
});

it("a threaded failure falls back, is remembered, and the next proof goes straight to one thread", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  FakeWorker.behave = (worker, message) =>
    message.type === "load" && message.threads! > 1
      ? worker.emit({
          error: "Proof worker threads failed to start.",
          threadPoolFailed: true,
        })
      : proves(worker, message);
  const { proveTransact, starkProverThreading } = await prover();
  const reason = {
    code: "threads-error",
    message: "Proof worker threads failed to start.",
  };
  const first = await proveTransact("{}");
  expect(first).toMatchObject({ threads: 1, singleThreadReason: reason });
  expect(
    FakeWorker.created.map((worker) => worker.messages[0].threads),
  ).toEqual([8, 1]);
  expect(FakeWorker.created[0].terminated).toBe(true);
  expect(starkProverThreading()).toEqual({ threads: 1, reason });
  const reports: unknown[] = [];
  const second = await proveTransact("{}", (_, progress) =>
    reports.push(progress),
  );
  expect(second).toMatchObject({ threads: 1, singleThreadReason: reason });
  expect(FakeWorker.created).toHaveLength(3);
  expect(FakeWorker.created[2].messages[0].threads).toBe(1);
  expect(reports[0]).toMatchObject({ singleThreadReason: reason });
  expect(warn).toHaveBeenCalledTimes(1);
});

it("a threaded worker that does not start in time is replaced while warming", async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  // A threaded worker that never answers.
  FakeWorker.behave = (worker, message) =>
    message.type === "load" && message.threads! > 1
      ? undefined
      : proves(worker, message);
  const { proveTransact, starkProverThreading, warmStarkProver } =
    await prover();
  const release = warmStarkProver();
  // No proof waits on a warm-up, so a slow download gets longer than a proof would.
  await vi.advanceTimersByTimeAsync(15_000);
  expect(FakeWorker.created[0].terminated).toBe(false);
  await vi.advanceTimersByTimeAsync(105_000);
  expect(FakeWorker.created[0].terminated).toBe(true);
  expect(starkProverThreading()).toEqual({
    threads: 1,
    reason: { code: "threads-timeout" },
  });
  expect(FakeWorker.created).toHaveLength(2);
  const proof = proveTransact("{}");
  await vi.advanceTimersByTimeAsync(200);
  expect(await proof).toMatchObject({
    threads: 1,
    singleThreadReason: { code: "threads-timeout" },
  });
  // The single-threaded warm worker proved it, without waiting; the next one warms on one thread.
  expect(FakeWorker.created[1].messages.map(({ type }) => type)).toEqual([
    "load",
    "prove",
  ]);
  expect(FakeWorker.created.slice(2).map(({ messages }) => messages)).toEqual([
    [expect.objectContaining({ type: "load", threads: 1 })],
  ]);
  release();
});

it("paces proving from this device's last proof of the circuit on as many threads", async () => {
  const { estimatedProvingMs, proveConsolidate } = await prover();
  expect(estimatedProvingMs("transact", 1)).toBe(12_000);
  expect(estimatedProvingMs("consolidate", 1)).toBe(24_000);
  expect(estimatedProvingMs("transact", 8)).toBe(2_000);
  stored.set(
    "seal:proof-timings",
    JSON.stringify({ "transact:8": 1_400, "consolidate:8": 50 }),
  );
  expect(estimatedProvingMs("transact", 8)).toBe(1_400);
  // Out of range: the default.
  expect(estimatedProvingMs("consolidate", 8)).toBe(4_000);
  stored.set("seal:proof-timings", "{");
  expect(estimatedProvingMs("transact", 8)).toBe(2_000);
  vi.stubGlobal("localStorage", {
    getItem: () => {
      throw new Error("blocked");
    },
    setItem: () => {
      throw new Error("blocked");
    },
  });
  expect(estimatedProvingMs("transact", 8)).toBe(2_000);
  // Storage that refuses does not fail the proof.
  await expect(proveConsolidate("{}")).resolves.toMatchObject({ threads: 8 });
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  });
  stored.clear();
  await proveConsolidate("{}");
  expect(Object.keys(JSON.parse(stored.get("seal:proof-timings")!))).toEqual([
    "consolidate:8",
  ]);
});

it("a cancelled proof terminates its worker", async () => {
  const controller = new AbortController();
  FakeWorker.behave = (worker, message) => {
    if (message.type === "load") proves(worker, message);
    if (message.type === "prove") controller.abort();
  };
  const { proveTransact } = await prover();
  const proof = proveTransact("{}", undefined, controller.signal);
  await expect(proof).rejects.toMatchObject({ name: "AbortError" });
  expect(FakeWorker.created).toHaveLength(1);
  expect(FakeWorker.created[0].terminated).toBe(true);
});

it("a threaded proof that times out while proving says it failed, not that it did not start", async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  // The threaded worker loads, then never finishes the proof.
  FakeWorker.behave = (worker, message) =>
    message.type === "prove" && worker.threads > 1
      ? worker.emit({
          phase: "proving",
          threads: worker.threads,
          build: "pkg-threads",
        })
      : proves(worker, message);
  const { proveTransact, starkProverThreading } = await prover();
  const proof = proveTransact("{}");
  await vi.advanceTimersByTimeAsync(60_200);
  const reason = {
    code: "threads-error",
    message: "Proof generation timed out.",
  };
  expect(await proof).toMatchObject({ threads: 1, singleThreadReason: reason });
  expect(starkProverThreading()).toEqual({ threads: 1, reason });
});

it("a warm threaded worker that fails while a proof waits to paint sends that proof to one thread", async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  // Frames never come (a background page): the proof waits out its 100 ms.
  vi.stubGlobal("requestAnimationFrame", () => 0);
  FakeWorker.behave = (worker, message) =>
    message.type === "load" && message.threads! > 1
      ? undefined
      : proves(worker, message);
  const { proveTransact, warmStarkProver } = await prover();
  const release = warmStarkProver();
  await vi.advanceTimersByTimeAsync(119_950);
  // The warm threaded worker times out at 120 s, inside this proof's wait.
  const proof = proveTransact("{}");
  await vi.advanceTimersByTimeAsync(200);
  expect(await proof).toMatchObject({
    threads: 1,
    singleThreadReason: { code: "threads-timeout" },
  });
  // The single-threaded replacement proved it: no second threaded worker, no second timeout.
  expect(
    FakeWorker.created.map((worker) => worker.messages[0].threads),
  ).toEqual([8, 1, 1]);
  expect(FakeWorker.created[1].messages.map(({ type }) => type)).toEqual([
    "load",
    "prove",
  ]);
  release();
});

it("a proof that claims a warm threaded worker still loading waits the normal time from the claim", async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  // A threaded worker that never answers.
  FakeWorker.behave = (worker, message) =>
    message.type === "load" && message.threads! > 1
      ? undefined
      : proves(worker, message);
  const { proveTransact, warmStarkProver } = await prover();
  const release = warmStarkProver();
  await vi.advanceTimersByTimeAsync(10_000);
  const proof = proveTransact("{}");
  await vi.advanceTimersByTimeAsync(200);
  expect(FakeWorker.created[0].messages.map(({ type }) => type)).toEqual([
    "load",
  ]);
  // 15 s after the claim, not 120 s after the warm-up began.
  await vi.advanceTimersByTimeAsync(14_000);
  expect(FakeWorker.created[0].terminated).toBe(false);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(FakeWorker.created[0].terminated).toBe(true);
  await vi.advanceTimersByTimeAsync(200);
  expect(await proof).toMatchObject({
    threads: 1,
    singleThreadReason: { code: "threads-timeout" },
  });
  release();
});

/** A browser that reserves at most `limit` pages of shared memory, as iOS reserves less than 4 GiB. */
const reservesAtMost =
  (limit: number, then = proves) =>
  (worker: FakeWorker, message: Message) =>
    message.type === "load" &&
    message.threads! > 1 &&
    (message.maxPages ?? 65_536) > limit
      ? worker.emit({
          error: `The browser refused ${message.maxPages! / 16} MiB of shared memory`,
          outOfMemory: true,
          reserve: true,
        })
      : then(worker, message);

it("asks for at most 2 GiB of shared memory, and 1 GiB for a transact where 2 GiB was refused", async () => {
  const { proveConsolidate, proveTransact, sharedMemoryPages } = await prover();
  expect(sharedMemoryPages("transact")).toBe(32_768);
  expect(sharedMemoryPages("consolidate")).toBe(32_768);
  await proveTransact("{}");
  await proveConsolidate("{}");
  expect(
    FakeWorker.created.map((worker) => worker.messages[0].maxPages),
  ).toEqual([32_768, 32_768]);
  // A browser that refused 2 GiB: a transact still asks for 1 GiB, a consolidation can't.
  stored.set("seal:prover-shared-memory", JSON.stringify({ pages: 32_768 }));
  const fresh = await prover();
  expect(fresh.sharedMemoryPages("transact")).toBe(16_384);
  expect(fresh.sharedMemoryPages("consolidate")).toBeUndefined();
  expect(fresh.starkProverThreading("transact")).toEqual({ threads: 8 });
  expect(fresh.starkProverThreading("consolidate")).toEqual({
    threads: 1,
    reason: { code: "memory" },
  });
});

it("a refused shared memory retries smaller, then on one thread, and is remembered", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  // A standard worker where the browser grants only 1 GiB.
  FakeWorker.behave = reservesAtMost(16_384);
  const { proveConsolidate, proveTransact, starkProverThreading } =
    await prover();
  const transact = await proveTransact("{}");
  expect(transact).toMatchObject({ threads: 8, build: "pkg-threads" });
  expect(
    FakeWorker.created.map(({ messages }) => [
      messages[0].threads,
      messages[0].maxPages,
    ]),
  ).toEqual([
    [8, 32_768],
    [8, 16_384],
  ]);
  expect(JSON.parse(stored.get("seal:prover-shared-memory")!)).toMatchObject({
    pages: 32_768,
  });
  // A consolidation needs 2 GiB: one thread, straight away, and says why.
  const consolidate = await proveConsolidate("{}");
  expect(consolidate).toMatchObject({
    threads: 1,
    singleThreadReason: { code: "memory" },
  });
  expect(FakeWorker.created).toHaveLength(3);
  expect(starkProverThreading("transact")).toEqual({ threads: 8 });
  expect(warn).toHaveBeenCalledTimes(1);
  // No shared reservation at all: a transact moves to one thread too.
  FakeWorker.behave = reservesAtMost(0);
  stored.clear();
  const none = await prover();
  expect(await none.proveTransact("{}")).toMatchObject({
    threads: 1,
    singleThreadReason: { code: "memory" },
  });
  expect(
    FakeWorker.created
      .slice(3)
      .map(({ messages }) => [messages[0].threads, messages[0].maxPages]),
  ).toEqual([
    [8, 32_768],
    [8, 16_384],
    [1, undefined],
  ]);
});

it("a warm worker whose memory is refused is replaced by a smaller one, which the next transact claims", async () => {
  FakeWorker.behave = reservesAtMost(16_384);
  const { proveTransact, warmStarkProver } = await prover();
  const release = warmStarkProver();
  await flush();
  expect(
    FakeWorker.created.map(({ messages, terminated }) => [
      messages[0].maxPages,
      terminated,
    ]),
  ).toEqual([
    [32_768, true],
    [16_384, false],
  ]);
  await proveTransact("{}");
  expect(FakeWorker.created).toHaveLength(2);
  expect(FakeWorker.created[1].messages.map(({ type }) => type)).toEqual([
    "load",
    "prove",
  ]);
  release();
});

it("a threaded proof that runs out of memory is retried once on one thread", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  FakeWorker.behave = (worker, message) =>
    message.type === "prove" && worker.threads > 1
      ? worker.emit({ error: "Out of memory", outOfMemory: true })
      : proves(worker, message);
  const { proveTransact, starkProverThreading } = await prover();
  const proof = await proveTransact("{}");
  expect(proof).toMatchObject({
    threads: 1,
    singleThreadReason: { code: "memory" },
  });
  expect(FakeWorker.created.map((worker) => worker.threads)).toEqual([8, 1]);
  expect(FakeWorker.created[0].terminated).toBe(true);
  expect(starkProverThreading()).toEqual({
    threads: 1,
    reason: { code: "memory" },
  });
});

it("a proof that doesn't fit on one thread either says so plainly", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  FakeWorker.behave = (worker, message) =>
    message.type === "prove"
      ? worker.emit({ error: "Out of memory", outOfMemory: true })
      : proves(worker, message);
  const { ProofOutOfMemory, proveTransact } = await prover();
  const failure = await proveTransact("{}").catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(ProofOutOfMemory);
  expect((failure as Error).message).toBe(
    "This device ran out of memory while making the private proof. Nothing was sent and your funds are safe. Close other apps and try again, or use SEAL in Safari or on a desktop browser.",
  );
  // Both tries ended, and each terminated its worker.
  expect(FakeWorker.created.map((worker) => worker.terminated)).toEqual([
    true,
    true,
  ]);
});

it("never keeps a second prover beside a running proof", async () => {
  let most = 0;
  FakeWorker.behave = (worker, message) => {
    most = Math.max(
      most,
      FakeWorker.created.filter((w) => !w.terminated).length,
    );
    proves(worker, message);
  };
  const { proveConsolidate, proveTransact, warmStarkProver } = await prover();
  const release = warmStarkProver();
  await flush();
  // A merge, then the transact it makes room for, as a swap of many notes runs them.
  await proveConsolidate("{}");
  await proveTransact("{}");
  // Include the replacement warm worker in the count.
  await vi.waitFor(() => expect(FakeWorker.created).toHaveLength(3));
  release();
  expect(most).toBe(1);
});
