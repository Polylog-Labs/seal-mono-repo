import { copyFileSync, mkdtempSync, readFileSync } from "node:fs";
import { cpus, platform, arch, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test, type Page } from "./fixtures/test";
import { rolldown } from "rolldown";
import { starkProverVersion } from "../../../scripts/build/stark-prover-version.ts";

// The hash-based prover (src/stark-prover.ts) under the development server and the built site
// (playwright.stark-prover.config.ts): cross-origin isolation, a threaded proof of a fixture
// witness checked by the native verifier in Node, the single-threaded fallback of a page without
// isolation, cancellation, and the release pins of the assets served to the browser.

const release = new URL("../../../releases/prover/seal-wasm/", import.meta.url);
const witness = readFileSync(
  new URL("./fixtures/stark-transact-witness.json", import.meta.url),
  "utf8",
);
const MODULE = "/__stark-prover-check.js";
/** Where the build serves the prover: /prover/<version>/. */
const version = starkProverVersion();

/** The committed single-threaded build in Node: the verifier and helpers the test checks with. */
async function nodeProver() {
  // An ES module outside a "type": "module" package: load it as .mjs.
  const module = join(mkdtempSync(join(tmpdir(), "seal-stark-")), "seal.mjs");
  copyFileSync(new URL("pkg/seal_wasm.js", release), module);
  const seal = await import(pathToFileURL(module).href);
  seal.initSync({
    module: readFileSync(new URL("pkg/seal_wasm_bg.wasm", release)),
  });
  return seal;
}

let bundle: string | undefined;
/**
 * The built site does not ship src/stark-prover.ts on its own. Serve the
 * module, bundled here, at a same-origin path so the page's own policy applies to it.
 */
async function moduleFor(page: Page, project: string) {
  if (project !== "preview") return "/src/stark-prover.ts";
  if (!bundle) {
    const build = await rolldown({
      input: new URL("../src/stark-prover.ts", import.meta.url).pathname,
      platform: "browser",
      transform: {
        define: {
          "import.meta.env.VITE_STARK_PROVER": JSON.stringify(version),
          "import.meta.env.VITE_SHELL": JSON.stringify("web"),
        },
      },
    });
    try {
      bundle = (await build.generate({ format: "esm" })).output[0].code;
    } finally {
      await build.close();
    }
  }
  const code = bundle;
  await page.route(`**${MODULE}`, (route) =>
    route.fulfill({ contentType: "text/javascript", body: code }),
  );
  return MODULE;
}

test("the STARK prover proves with threads in an isolated page and verifies", async ({
  page,
}, testInfo) => {
  test.setTimeout(600_000);
  const project = testInfo.project.name;
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const response = await page.goto("/");
  expect(response?.headers()["cross-origin-opener-policy"]).toBe("same-origin");
  expect(response?.headers()["cross-origin-embedder-policy"]).toBe(
    "require-corp",
  );
  for (const [path, contentType] of [
    [`/prover/${version}/stark-prover.js`, /^(text|application)\/javascript\b/],
    [
      `/prover/${version}/pkg-threads/seal_wasm_bg.wasm`,
      /^application\/wasm\b/,
    ],
  ] as const) {
    const served = await page.request.get(path);
    expect(served.ok()).toBe(true);
    expect(served.headers()["content-type"], path).toMatch(contentType);
    expect(served.headers()["content-security-policy"]).toMatch(
      /^default-src 'none'; script-src 'self' blob: 'wasm-unsafe-eval'; connect-src 'self'/,
    );
    expect(served.headers()["cross-origin-embedder-policy"]).toBe(
      "require-corp",
    );
  }
  const module = await moduleFor(page, project);
  const run = await page.evaluate(
    async ({ module, witness }) => {
      const stark = await import(module);
      const phases: string[] = [];
      let frames = 0;
      let framesAtProofStart = 0;
      let frame: number;
      const paint = () => {
        frames++;
        frame = requestAnimationFrame(paint);
      };
      frame = requestAnimationFrame(paint);
      const started = performance.now();
      const proof = await stark.proveTransact(
        witness,
        (_: string, progress: { phase: string; status: string }) => {
          phases.push(`${progress.status}:${progress.phase}`);
          if (progress.phase === "proving" && progress.status === "generating")
            framesAtProofStart = frames;
        },
      );
      cancelAnimationFrame(frame);
      const wallMs = performance.now() - started;
      const helpers = await stark.loadHelpers();
      return {
        isolated: crossOriginIsolated,
        threads: stark.starkProverThreads(),
        cores: navigator.hardwareConcurrency,
        framesAtProofStart,
        framesWhileProving: frames - framesAtProofStart,
        proof,
        wallMs,
        phases,
        browserVerifies: helpers.verifyTransact(
          proof.result.proof,
          proof.result.publicValues,
        ),
        scope: helpers.scope(BigInt(31337), proof.result.pool),
      };
    },
    { module, witness },
  );
  expect(run.isolated).toBe(true);
  expect(run.threads).toBe(Math.min(8, Math.max(1, run.cores - 2)));
  expect(run.proof.threads).toBe(run.threads);
  expect(run.framesAtProofStart).toBeGreaterThan(0);
  expect(run.framesWhileProving).toBeGreaterThan(0);
  expect(run.proof.build).toBe(run.threads > 1 ? "pkg-threads" : "pkg");
  expect(run.phases).toEqual([
    "generating:loading",
    "generating:loading",
    "generating:proving",
    "complete:proving",
  ]);
  const { result } = run.proof;
  expect(result.method).toBe("transact");
  expect(result.publicValues).toHaveLength(76);
  expect(run.browserVerifies).toBe(true);

  // The native verifier in Node accepts it, and the nullifiers it binds are the inputs'.
  const seal = await nodeProver();
  const w = JSON.parse(witness);
  expect(seal.verifyTransact(result.proof, result.publicValues)).toBe(true);
  const tampered = [...result.publicValues];
  tampered[0] = (tampered[0] + 1) % 2130706433;
  expect(seal.verifyTransact(result.proof, tampered)).toBe(false);
  // The helpers rebuild each input's commitment and the nullifier at its leaf (inputs 0 and 1
  // are leaves 0 and 1 of the fixture's tree).
  const scope = seal.scope(31337n, w.pool);
  expect(run.scope).toEqual(scope);
  expect(result.nf).toEqual(
    w.in.map(
      (
        note: {
          sk: number[];
          blind: number[];
          pk: string;
          position: string;
          shares: string;
          cm: string;
        },
        index: number,
      ) => {
        const cm = seal.noteCommitment(
          note.position,
          note.shares,
          seal.precommitment(note.pk, note.blind),
        );
        expect(cm).toBe(note.cm);
        return seal.nullifier(note.sk, cm, index, scope);
      },
    ),
  );
  expect(BigInt(result.changeNote.shares)).toBe(
    BigInt(w.in[0].shares) +
      BigInt(w.in[1].shares) -
      BigInt(w.toShares) -
      BigInt(w.feeShares),
  );

  const measured = {
    project,
    browser: `chromium ${page.context().browser()?.version()}`,
    machine: `${platform()} ${arch()}, ${cpus().length} cores, ${cpus()[0]?.model}`,
    threads: run.proof.threads,
    provingMs: Math.round(run.proof.ms),
    wallMs: Math.round(run.wallMs),
    wasmMemoryMiB: Math.round(run.proof.memoryBytes / 2 ** 20),
  };
  console.log(`STARK transact proof: ${JSON.stringify(measured)}`);
  await testInfo.attach("stark-transact", {
    body: JSON.stringify(measured, null, 2),
    contentType: "application/json",
  });
  expect(errors).toEqual([]);
});

test("a page without isolation proves with one thread, and a proof can be cancelled", async ({
  page,
}, testInfo) => {
  test.setTimeout(600_000);
  // An IPFS gateway serves the site without COOP and COEP.
  await page.route(
    (url) => url.pathname === "/",
    async (route) => {
      const response = await route.fetch();
      const headers = { ...response.headers() };
      delete headers["cross-origin-opener-policy"];
      delete headers["cross-origin-embedder-policy"];
      await route.fulfill({ response, headers });
    },
  );
  await page.goto("/");
  const module = await moduleFor(page, testInfo.project.name);
  const run = await page.evaluate(
    async ({ module, witness }) => {
      const stark = await import(module);
      const controller = new AbortController();
      const cancelled = stark
        .proveTransact(witness, undefined, controller.signal)
        .then(
          () => "proved",
          (error: Error) => error.name,
        );
      setTimeout(() => controller.abort(), 200);
      const proof = await stark.proveTransact(witness);
      return {
        isolated: crossOriginIsolated,
        threads: stark.starkProverThreads(),
        cancelled: await cancelled,
        proof: {
          threads: proof.threads,
          build: proof.build,
          ms: proof.ms,
          memoryBytes: proof.memoryBytes,
          values: proof.result.publicValues.length,
          singleThreadReason: proof.singleThreadReason,
        },
      };
    },
    { module, witness },
  );
  expect(run.isolated).toBe(false);
  expect(run.threads).toBe(1);
  expect(run.cancelled).toBe("AbortError");
  expect(run.proof).toMatchObject({
    threads: 1,
    build: "pkg",
    values: 76,
    singleThreadReason: { code: "not-isolated" },
  });
  console.log(
    `STARK transact proof, one thread (${testInfo.project.name}): ${Math.round(run.proof.ms)} ms, ${Math.round(run.proof.memoryBytes / 2 ** 20)} MiB`,
  );
});

test("a warm worker loads the threaded prover ahead and proves the next proof", async ({
  page,
}, testInfo) => {
  test.setTimeout(600_000);
  await page.addInitScript(() => {
    // Exercise two real Rayon threads even on small runners. The first test
    // checks the browser's actual core count and the normal thread selection.
    if (navigator.hardwareConcurrency < 4)
      Object.defineProperty(navigator, "hardwareConcurrency", { value: 4 });
    const NativeWorker = globalThis.Worker;
    const log: string[] = [];
    (globalThis as any).proverLog = log;
    globalThis.Worker = class extends NativeWorker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        if (!new URL(url, location.href).pathname.endsWith("/stark-prover.js"))
          return;
        log.push("spawn");
        this.addEventListener("message", ({ data }) =>
          log.push(data.phase ?? (data.result ? "result" : "error")),
        );
      }
    };
  });
  await page.goto("/");
  const module = await moduleFor(page, testInfo.project.name);
  const run = await page.evaluate(
    async ({ module, witness }) => {
      const stark = await import(module);
      const log: string[] = (globalThis as any).proverLog;
      const release = stark.warmStarkProver();
      while (!log.includes("ready"))
        await new Promise((resolve) => setTimeout(resolve, 20));
      const warmLog = [...log];
      const started = performance.now();
      let provingAt = 0;
      const proof = await stark.proveTransact(
        witness,
        (_: string, progress: { phase: string; status: string }) => {
          if (progress.phase === "proving" && !provingAt)
            provingAt = performance.now();
        },
      );
      release();
      return {
        warmLog,
        log: [...log],
        threads: proof.threads,
        build: proof.build,
        verified: (await stark.loadHelpers()).verifyTransact(
          proof.result.proof,
          proof.result.publicValues,
        ),
        toProvingMs: provingAt - started,
      };
    },
    { module, witness },
  );
  expect(run.warmLog).toEqual(["spawn", "loading", "ready"]);
  // The proof ran on the warm worker: no second worker before its result.
  expect(run.log.slice(0, 5)).toEqual([
    "spawn",
    "loading",
    "ready",
    "proving",
    "result",
  ]);
  expect(run.threads).toBeGreaterThan(1);
  expect(run.build).toBe("pkg-threads");
  expect(run.verified).toBe(true);
  console.log(
    `STARK warm worker (${testInfo.project.name}, ${run.threads} threads): call to proving ${Math.round(run.toProvingMs)} ms`,
  );
});

test("the browser receives the pinned prover assets", async ({ page }) => {
  const { files } = JSON.parse(
    readFileSync(new URL("manifest.json", release), "utf8"),
  ) as { files: Record<string, { bytes: number; sha256: string }> };

  await page.goto("/");
  for (const [path, pin] of Object.entries(files)) {
    const actual = await page.evaluate(
      async ({ path, version }) => {
        const response = await fetch(`/prover/${version}/${path}`);
        if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
        const bytes = await response.arrayBuffer();
        const digest = await crypto.subtle.digest("SHA-256", bytes);
        const sha256 = Array.from(new Uint8Array(digest), (b) =>
          b.toString(16).padStart(2, "0"),
        ).join("");
        return { bytes: bytes.byteLength, sha256 };
      },
      { path, version },
    );
    expect(actual, path).toEqual(pin);
  }
});

test("the app loads in the isolated page without a blocked resource", async ({
  page,
}) => {
  const blocked: string[] = [];
  // A resource COEP or CORP refuses fails with net::ERR_BLOCKED_BY_RESPONSE (the app itself
  // aborts some requests it no longer needs).
  page.on("requestfailed", (request) => {
    const error = request.failure()?.errorText ?? "";
    if (/BLOCKED_BY/.test(error)) blocked.push(`${request.url()} ${error}`);
  });
  page.on("console", (message) => {
    if (/Cross-Origin|COEP|CORP|BLOCKED_BY/i.test(message.text()))
      blocked.push(message.text());
  });
  await page.goto("/sandbox", { waitUntil: "networkidle" });
  await expect(page.locator("#root")).not.toBeEmpty();
  expect(await page.evaluate(() => crossOriginIsolated)).toBe(true);
  expect(blocked).toEqual([]);
});

test("a stalled threaded worker is terminated before a single worker verifies the proof", async ({
  page,
}, testInfo) => {
  await page.addInitScript(() => {
    // An outer worker can start and still wait indefinitely for its Rayon children.
    Object.defineProperty(navigator, "hardwareConcurrency", { value: 8 });
    const NativeWorker = globalThis.Worker;
    let stalledWorker: Worker | undefined;
    globalThis.Worker = class extends NativeWorker {
      override postMessage(
        message: any,
        arg?: StructuredSerializeOptions | Transferable[],
      ) {
        const options = Array.isArray(arg) ? { transfer: arg } : arg;
        if (!this.url.pathname.endsWith("/stark-prover.js")) {
          super.postMessage(message, options);
          return;
        }
        if (message.threads > 1) {
          (globalThis as any).threadedLoads =
            ((globalThis as any).threadedLoads ?? 0) + 1;
          stalledWorker = this;
          this.dispatchEvent(
            new MessageEvent("message", {
              data: {
                phase: "loading",
                threads: message.threads,
                build: "pkg-threads",
              },
            }),
          );
          return;
        }
        if (stalledWorker)
          throw new Error(
            "The threaded worker was not terminated before retrying",
          );
        super.postMessage(message, options);
      }

      private readonly url: URL;

      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        this.url = new URL(url, location.href);
      }

      override terminate() {
        if (stalledWorker === this) stalledWorker = undefined;
        super.terminate();
      }
    };
  });
  const fixture = "/__stark-prover-check.html";
  await page.route(`**${fixture}`, (route) =>
    route.fulfill({
      contentType: "text/html",
      headers: {
        "cross-origin-opener-policy": "same-origin",
        "cross-origin-embedder-policy": "require-corp",
      },
      body: "<!doctype html><title>STARK prover test</title>",
    }),
  );
  await page.goto(fixture);
  const module = await moduleFor(page, testInfo.project.name);
  const run = await page.evaluate(
    async ({ module, witness }) => {
      const stark = await import(module);
      const reports: {
        id: string;
        status: string;
        phase: string;
        threads?: number;
      }[] = [];
      const proof = await stark.proveTransact(
        witness,
        (_: string, progress: (typeof reports)[number]) =>
          reports.push(progress),
      );
      // The failure is remembered: the next proof starts on one thread, without the wait.
      const again: typeof reports = [];
      const started = performance.now();
      let toProvingMs: number | undefined;
      const next = await stark.proveTransact(
        witness,
        (_: string, progress: (typeof reports)[number]) => {
          again.push(progress);
          if (progress.phase === "proving" && progress.status === "generating")
            toProvingMs ??= performance.now() - started;
        },
      );
      return {
        reports,
        proof,
        again,
        next: { threads: next.threads, reason: next.singleThreadReason },
        nextResult: next.result,
        toProvingMs,
        threadedLoads: (globalThis as any).threadedLoads,
      };
    },
    { module, witness },
  );
  expect(run.reports).toEqual([
    expect.objectContaining({ status: "generating", phase: "loading" }),
    expect.objectContaining({
      status: "generating",
      phase: "loading",
      threads: 6,
    }),
    expect.objectContaining({
      status: "generating",
      phase: "loading",
      threads: 1,
    }),
    expect.objectContaining({
      status: "generating",
      phase: "loading",
      threads: 1,
    }),
    expect.objectContaining({
      status: "generating",
      phase: "proving",
      threads: 1,
    }),
    expect.objectContaining({
      status: "complete",
      phase: "proving",
      threads: 1,
    }),
  ]);
  expect(new Set(run.reports.map(({ id }) => id)).size).toBe(1);
  expect(run.proof.singleThreadReason).toEqual({ code: "threads-timeout" });
  expect(run.reports.at(-1)).toMatchObject({
    singleThreadReason: { code: "threads-timeout" },
  });
  expect(run.threadedLoads).toBe(1);
  expect(run.next).toEqual({ threads: 1, reason: { code: "threads-timeout" } });
  expect(run.again[0]).toMatchObject({
    threads: undefined,
    singleThreadReason: { code: "threads-timeout" },
  });
  // Only startup would repeat the 15 s worker timeout. Proving can take longer.
  expect(run.toProvingMs).toBeLessThan(15_000);
  expect(run.proof.threads).toBe(1);
  expect(run.proof.build).toBe("pkg");
  const seal = await nodeProver();
  expect(
    seal.verifyTransact(run.proof.result.proof, run.proof.result.publicValues),
  ).toBe(true);
  expect(
    seal.verifyTransact(run.nextResult.proof, run.nextResult.publicValues),
  ).toBe(true);
});
