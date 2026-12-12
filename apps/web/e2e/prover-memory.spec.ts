import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";

// The prover under iOS's memory limits (playwright.stark-prover.config.ts, WebKit on an iPhone
// profile): real proofs of the benchmark's synthetic notes (src/benchmark-proofs.ts), checked by
// the browser's verifier, in a worker whose WebAssembly.Memory acts as iOS's does. A Home Screen
// web app can be restarted before the worker can report memory pressure. Check the measured
// heap after each verified proof as well as the reservation and the worker lifecycle.
const MiB = 1024 ** 2;

/**
 * Prepends to the prover worker a WebAssembly.Memory that refuses a shared maximum above `refuse`
 * pages (as iOS refuses the reservation), and gives a shared memory at most `clamp` pages
 * however much it asks for (so a proof runs out of memory while it proves).
 */
async function iosMemory(
  page: Page,
  { refuse, clamp }: { refuse?: number; clamp?: number },
) {
  await page.route("**/prover/**/stark-prover.js", async (route) => {
    const response = await route.fetch();
    const shim = `{
      const Native = WebAssembly.Memory;
      const refuse = ${refuse ?? "Infinity"};
      const clamp = ${clamp ?? "Infinity"};
      WebAssembly.Memory = function (descriptor) {
        if (descriptor?.shared) {
          const maximum = descriptor.maximum ?? 65536;
          if (maximum > refuse) throw new RangeError("Out of memory");
          return new Native({ ...descriptor, maximum: Math.min(maximum, clamp) });
        }
        return new Native(descriptor);
      };
      WebAssembly.Memory.prototype = Native.prototype;
    }\n`;
    await route.fulfill({ response, body: shim + (await response.text()) });
  });
}

type Provers = { live: number; most: number; created: number; pages: number[] };

/** Counts the page's prover workers alive at once (the WASM-threads pool's own workers aside). */
async function countProvers(page: Page) {
  await page.addInitScript(() => {
    const Native = Worker;
    const counts: Provers = { live: 0, most: 0, created: 0, pages: [] };
    (window as unknown as { provers: Provers }).provers = counts;
    window.Worker = class extends Native {
      private prover: boolean;
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        this.prover = String(url).includes("stark-prover");
        if (!this.prover) return;
        counts.created++;
        counts.most = Math.max(counts.most, ++counts.live);
        this.addEventListener("message", ({ data }) => {
          if (data.phase === "ready") counts.pages.push(data.maxPages);
        });
      }
      terminate() {
        if (this.prover) counts.live--;
        this.prover = false;
        super.terminate();
      }
    };
  });
}

type Row = {
  action: string;
  threads?: number;
  reason?: { code: string };
  memoryBytes?: number;
  error?: string;
};

/** Proves each `Action:notes` in turn, with a warm worker held as a page that proves holds it. */
function prove(page: Page, actions: string[]) {
  return page.evaluate(async (actions) => {
    const benchmark = await import("/src/benchmark-proofs.ts");
    const stark = await import("/src/stark-prover.ts");
    const release = stark.warmStarkProver();
    const rows: Row[] = [];
    try {
      for (const entry of actions) {
        const [action, count] = entry.split(":");
        try {
          const run = await benchmark.runBenchmarkProof(
            action as never,
            Number(count) as never,
            () => {},
            new AbortController().signal,
          );
          rows.push({
            action: entry,
            threads: run.threads,
            reason: run.singleThreadReason,
            memoryBytes: run.memoryBytes,
          });
        } catch (error) {
          rows.push({ action: entry, error: String(error) });
        }
      }
    } finally {
      release();
    }
    return {
      rows,
      provers: (window as unknown as { provers: Provers }).provers,
    };
  }, actions);
}

test.beforeEach(async ({ page }) => {
  page.on("pageerror", (error) => {
    throw error;
  });
  await countProvers(page);
});

async function homeScreen(page: Page) {
  await page.setViewportSize({ width: 440, height: 956 });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "standalone", { value: true });
    Object.defineProperty(navigator, "hardwareConcurrency", { value: 6 });
  });
  await page.goto("/");
}

test("back-to-back Home Screen sends and swaps stay within the compact proof heap", async ({
  page,
}) => {
  await iosMemory(page, { refuse: 8_192 });
  await homeScreen(page);
  const { rows, provers } = await prove(page, [
    "Send:1",
    "Send:2",
    "Swap:2",
    "Swap:1",
  ]);
  for (const row of rows) {
    expect(row.error).toBeUndefined();
    expect(row.threads).toBe(4);
    expect(row.memoryBytes).toBeLessThan(384 * MiB);
  }
  expect(provers).toEqual({
    live: 0,
    most: 1,
    created: 4,
    pages: [8_192, 8_192, 8_192, 8_192],
  });
});

test("compact mode also bounds batch slots and consolidations", async ({
  page,
}) => {
  await homeScreen(page);
  const witness = readFileSync(
    new URL("./fixtures/stark-transact-witness.json", import.meta.url),
    "utf8",
  );
  const batch = await page.evaluate(async (witness) => {
    const { proveBatch } = await import("/src/stark-prover.ts");
    const { threads, memoryBytes } = await proveBatch(witness);
    return { threads, memoryBytes };
  }, witness);
  expect(batch.threads).toBe(4);
  expect(batch.memoryBytes).toBeLessThan(256 * MiB);
  const { rows, provers } = await prove(page, ["Combine:8"]);
  expect(rows[0].error).toBeUndefined();
  expect(rows[0].threads).toBe(4);
  expect(rows[0].memoryBytes).toBeLessThan(768 * MiB);
  expect(provers.pages).toEqual([8_192, 16_384]);
});

test("an iPhone Home Screen transfer followed by a swap never reserves two proof heaps", async ({
  page,
}) => {
  await homeScreen(page);
  // Ask for a second proof while the first still owns its worker. A cancelled request
  // between the two must leave the queue without consuming a worker or releasing the first.
  const result = await page.evaluate(async () => {
    const { runBenchmarkProof } = await import("/src/benchmark-proofs.ts");
    const { warmStarkProver } = await import("/src/stark-prover.ts");
    const release = warmStarkProver();
    const { provers } = window as unknown as { provers: Provers };
    const idle = provers.created;
    const controller = new AbortController();
    const signal = new AbortController().signal;
    let started!: () => void;
    const proving = new Promise<void>((resolve) => (started = resolve));
    try {
      const send = runBenchmarkProof(
        "Send",
        2,
        (_, progress) => {
          if (progress?.phase === "proving") started();
        },
        signal,
      );
      await Promise.race([proving, send]);
      const cancelled = runBenchmarkProof(
        "Swap",
        2,
        () => {},
        controller.signal,
      ).then(
        () => "completed",
        (error) => error.name,
      );
      const swap = runBenchmarkProof("Swap", 2, () => {}, signal);
      // Both requests have had time to finish preparing their witnesses when the
      // next frame paints. Check that they are actually waiting for the send.
      await new Promise(requestAnimationFrame);
      const { pending } = await navigator.locks.query();
      const queued = pending?.filter(
        ({ name }) => name === "seal:stark-prover",
      ).length;
      controller.abort();
      const proofs = await Promise.all([send, swap]);
      return {
        idle,
        queued,
        provers,
        cancelled: await cancelled,
        threads: proofs.map((p) => p.threads),
      };
    } finally {
      release();
    }
  });
  expect(result.idle).toBe(0);
  expect(result.queued).toBe(2);
  expect(result.cancelled).toBe("AbortError");
  expect(result.provers).toEqual({
    live: 0,
    most: 1,
    created: 2,
    pages: [8_192, 8_192],
  });
  for (const threads of result.threads) expect(threads).toBeGreaterThan(1);
});

test("a swap, a send and a merge prove where only 512 MiB of shared memory is granted", async ({
  page,
}) => {
  test.setTimeout(600_000);
  await iosMemory(page, { refuse: 8_192 });
  await page.goto("/");
  expect(await page.evaluate(() => crossOriginIsolated)).toBe(true);
  const { rows, provers } = await prove(page, [
    "Swap:2",
    "Send:2",
    "Combine:8",
  ]);
  for (const row of rows) expect(row.error).toBeUndefined();
  const [swap, send, merge] = rows;
  // A merge needs a bigger reservation, so it runs on one thread.
  expect(swap.threads).toBeGreaterThan(1);
  expect(send.threads).toBeGreaterThan(1);
  expect(swap.memoryBytes).toBeLessThan(384 * MiB);
  expect(merge).toMatchObject({ threads: 1, reason: { code: "memory" } });
  expect(merge.memoryBytes).toBeLessThan(768 * MiB);
  expect(provers.most).toBe(1);
  // The next merge goes straight to one thread.
  expect(
    await page.evaluate(() =>
      JSON.parse(localStorage.getItem("seal:prover-shared-memory")!),
    ),
  ).toMatchObject({ pages: 16_384 });
});

test("a threaded proof that runs out of memory is proved again on one thread", async ({
  page,
}) => {
  test.setTimeout(600_000);
  // The reservation succeeds but holds only 128 MiB: the threaded proof fails while it proves.
  await iosMemory(page, { clamp: 2_048 });
  await page.goto("/");
  const { rows, provers } = await prove(page, ["Swap:2"]);
  expect(rows[0].error).toBeUndefined();
  expect(rows[0]).toMatchObject({ threads: 1, reason: { code: "memory" } });
  expect(rows[0].memoryBytes).toBeLessThan(384 * MiB);
  expect(provers.most).toBe(1);
});

test("a browser that grants no shared memory proves every kind on one thread", async ({
  page,
}) => {
  test.setTimeout(600_000);
  await iosMemory(page, { refuse: 0 });
  await page.goto("/");
  const { rows, provers } = await prove(page, ["Swap:2", "Combine:2"]);
  for (const row of rows) {
    expect(row.error).toBeUndefined();
    expect(row).toMatchObject({ threads: 1, reason: { code: "memory" } });
  }
  expect(rows[0].memoryBytes).toBeLessThan(384 * MiB);
  expect(rows[1].memoryBytes).toBeLessThan(768 * MiB);
  expect(provers.most).toBe(1);
});
