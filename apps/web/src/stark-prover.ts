/**
 * The hash-based STARK prover (crates/seal-wasm, @seal-pool/prover) in the app.
 *
 * - `proveTransact` and `proveConsolidate` prove in a module Web Worker
 *   (`/prover/<version>/stark-prover.js`, from workers/stark-prover.ts), one worker per proof: cancelling terminates it, and the WASM
 *   memory of a proof can be reclaimed with it.
 * - A cross-origin isolated page tries WASM threads first. Without isolation or when the
 *   threaded worker cannot run, the proof runs in a single-threaded worker, and says why
 *   (`SingleThreadReason`); a threaded failure is remembered until the page reloads.
 * - The threaded build's memory is shared, and a browser reserves a shared memory's whole maximum
 *   up front. On iOS, compact proofs recompute large tables in blocks, including on one thread.
 *   They request 512 MiB for transfers, swaps and batch slots, 1 GiB for consolidations.
 *   Elsewhere a warm worker asks for 2 GiB to
 *   fit either kind and can fall back to 1 GiB where the browser refuses 2 GiB. A size
 *   the browser refuses is remembered on this device (`seal:prover-shared-memory`). A
 *   threaded proof that runs out of memory is retried once on one thread; a proof that doesn't
 *   fit on one thread either fails with `ProofOutOfMemory`'s plain message.
 * - `warmStarkProver` loads the runtime ahead of the proof, except on iOS.
 * - `loadHelpers` loads the pinned single-threaded build on this thread and returns the helpers of
 *   `@seal-pool/prover`'s `loadHelpers`, by the same names and signatures (`StarkHelpers`).
 *
 * The runtime is checked against the pins of releases/prover/seal-wasm/manifest.json, which
 * this bundle carries, before it is compiled. The build serves the worker and the runtime under
 * /prover/<version>/, a hash of those pins and of the worker (scripts/build/stark-prover-version.ts),
 * so a page left open across a deploy loads its own prover or none, never a newer one.
 *
 * In the SEAL app (`appShell`, platform/shell.ts) the same proofs run natively on every core
 * (apps/native/core: the same Rust functions, checked by the same verifiers), no worker is
 * warmed, and `loadHelpers` still loads the pinned single-threaded build for its synchronous
 * helpers.
 */
import { en } from "../../shared/i18n/core";
import { appleWebKit } from "../../shared/apple-webkit";
import { proofEnded, proofRunning, proofStarted } from "./proof-activity";
import { appShell } from "./platform/shell";
import manifest from "../../../releases/prover/seal-wasm/manifest.json" with { type: "json" };
import { untilAborted } from "./until-aborted";
import type {
  BatchSlotResult,
  ConsolidateResult,
  ConsolidateWitness,
  Membership,
  NoteFile,
  NoteSecretKind,
  Rebuilt,
  TransactResult,
  TransactWitness,
} from "../../../crates/seal-wasm/js/types";

export type {
  BatchSlotResult,
  ConsolidateResult,
  ConsolidateWitness,
  NoteFile,
  NoteSecretKind,
  Rebuilt,
  TransactResult,
  TransactWitness,
};

const pins = manifest.files;

/**
 * Where this build serves its prover (scripts/build/stark-prover-version.ts). Read when used:
 * Node (the e2e fixtures) imports this module without Vite's `import.meta.env`.
 */
export const starkProverRoot = () =>
  `/prover/${import.meta.env.VITE_STARK_PROVER}/`;

/** A direct transact, a batch slot of a transact witness, or a consolidation. */
export type StarkProofKind = "transact" | "batch" | "consolidate";
/** The WASM build a worker loaded, or `native` in the SEAL app. */
type Build = "pkg" | "pkg-threads" | "native";

/**
 * Why a proof runs on one thread, when it does: the page is not cross-origin isolated, the
 * browser has no shared memory, the device has too few cores to spare, the threaded worker did
 * not start in time or failed, or the browser refused the threaded prover's memory. The last
 * three are remembered for the rest of the page's life; a refused size also on this device.
 */
export type SingleThreadReason =
  | { code: "not-isolated" }
  | { code: "no-shared-memory" }
  | { code: "few-cores"; cores: number }
  | { code: "threads-timeout" }
  | { code: "threads-error"; message: string }
  | { code: "memory" };

/** What a STARK proof reports while it runs. */
export interface StarkProofProgress {
  id: string;
  kind: StarkProofKind;
  status: "generating" | "complete" | "failed";
  /** `loading`: fetching, checking and compiling the runtime; `proving`: the proof itself. */
  phase: "loading" | "proving";
  elapsedMs: number;
  provingElapsedMs?: number;
  /** How long proving is expected to take on this device (`estimatedProvingMs`). */
  estimatedComputeMs: number;
  threads?: number;
  build?: Build;
  /** Set when the proof runs on one thread. */
  singleThreadReason?: SingleThreadReason;
}
export type StarkProgress = (
  message: string,
  progress: StarkProofProgress,
) => void;

/** A finished proof: the prover's result, and what it cost in the worker. */
export interface StarkProof<R> {
  result: R;
  /** Proving time in the worker, without loading the runtime. */
  ms: number;
  /** The WASM memory after the proof: the proof's peak heap. */
  memoryBytes: number;
  threads: number;
  build: Build;
  /** Set when the proof ran on one thread. */
  singleThreadReason?: SingleThreadReason;
}

const PROVING_MESSAGE = en("Generating your private proof…");
const THREADED_LOADING_TIMEOUT_MS = 15_000;
const SINGLE_LOADING_TIMEOUT_MS = 45_000;
/** A background warm-up waits longer: no proof waits on it, and a slow link needs the time. */
const WARM_LOADING_TIMEOUT_MS = 120_000;
const WORKER_TIMEOUT = en("Proof generation timed out.");
/** How long an unused warm worker outlives the last page that asked for it. */
const WARM_GRACE_MS = 10_000;

export class ProofWorkerUnavailable extends Error {}

/**
 * The browser refused the proof memory. From a worker: `refusedPages` is the shared maximum it
 * would not reserve, else an allocation failed while proving. From `proveTransact` and
 * `proveConsolidate`, once one thread did not fit either: the plain message the person reads.
 */
export class ProofOutOfMemory extends Error {
  constructor(
    message: string,
    readonly refusedPages?: number,
  ) {
    super(message);
  }
}
const OUT_OF_MEMORY = en(
  "This device ran out of memory while making the private proof. Nothing was sent and your funds are safe. Close other apps and try again, or use SEAL in Safari or on a desktop browser.",
);

/**
 * The shared memory a threaded proof asks for, in 64 KiB pages: its peak heap with room to spare
 * for the selected proving mode.
 */
export const SHARED_MEMORY_PAGES: Record<StarkProofKind, number> = {
  transact: 16_384,
  batch: 16_384,
  consolidate: 32_768,
};
const COMPACT_MEMORY_PAGES: Record<StarkProofKind, number> = {
  transact: 8_192,
  batch: 8_192,
  consolidate: 16_384,
};
const SHARED_MEMORY_SIZES = [32_768, 16_384];
const SHARED_MEMORY_KEY = "seal:prover-shared-memory";
/** The smallest shared maximum this browser refused (`SHARED_MEMORY_KEY`), if any. */
let refused: number | undefined | null = null;
function refusedPages(): number | undefined {
  if (refused !== null) return refused;
  refused = undefined;
  try {
    const saved = JSON.parse(localStorage.getItem(SHARED_MEMORY_KEY) ?? "null");
    // Another browser (an update, or a synced profile) asks again.
    if (
      saved?.userAgent === navigator.userAgent &&
      Number.isSafeInteger(saved.pages) &&
      saved.pages > 0
    )
      refused = saved.pages as number;
  } catch {
    // No storage: every size is tried again on this page.
  }
  return refused;
}
function rememberRefused(pages: number) {
  refused = Math.min(refusedPages() ?? pages, pages);
  try {
    localStorage.setItem(
      SHARED_MEMORY_KEY,
      JSON.stringify({ pages: refused, userAgent: navigator.userAgent }),
    );
  } catch {
    // Remembered for this page only.
  }
}

// WebKit can keep a terminated worker's heap alive for seconds. On iOS an allocation can
// restart the entire page before the worker has a chance to report an out-of-memory error.
function mobileWebKit() {
  const device = appleWebKit()?.device;
  return device === "iphone" || device === "ipad";
}

/** The maximum to reserve for this proof, excluding sizes the browser has refused. */
export function sharedMemoryPages(
  kind: StarkProofKind = "transact",
): number | undefined {
  const compact = mobileWebKit();
  const need = compact ? COMPACT_MEMORY_PAGES[kind] : SHARED_MEMORY_PAGES[kind];
  const limit = refusedPages();
  const sizes = compact ? [need] : SHARED_MEMORY_SIZES;
  return sizes.find(
    (pages) => pages >= need && (limit === undefined || pages < limit),
  );
}

/** A threaded worker that failed on this page: later proofs go straight to one thread. */
let threadsFailed: SingleThreadReason | undefined;

/** The threads a proof of `kind` (any, without it) uses now, and why it is one when it is. */
export function starkProverThreading(kind?: StarkProofKind): {
  threads: number;
  reason?: SingleThreadReason;
} {
  if (globalThis.crossOriginIsolated !== true)
    return { threads: 1, reason: { code: "not-isolated" } };
  if (typeof SharedArrayBuffer !== "function")
    return { threads: 1, reason: { code: "no-shared-memory" } };
  const cores = Math.floor(Number(navigator.hardwareConcurrency) || 1);
  // Leave capacity for the browser while the worker runs.
  const threads = Math.min(8, Math.max(1, cores - 2));
  if (threads === 1) return { threads, reason: { code: "few-cores", cores } };
  if (threadsFailed) return { threads: 1, reason: threadsFailed };
  if (sharedMemoryPages(kind) === undefined)
    return { threads: 1, reason: { code: "memory" } };
  return { threads };
}

/** The threads a proof uses now (`starkProverThreading`). */
export function starkProverThreads(): number {
  return starkProverThreading().threads;
}

const warned = new Set<string>();
function warnSingleThread(reason: SingleThreadReason) {
  if (warned.has(reason.code)) return;
  warned.add(reason.code);
  console.warn(
    `SEAL prover: proving on one thread (${reason.code}${
      reason.code === "threads-error"
        ? `: ${reason.message}`
        : reason.code === "few-cores"
          ? `: ${reason.cores} cores`
          : ""
    }). Proofs take longer.`,
  );
}

/** `proving`: the threaded worker had loaded and was proving when it failed. */
function rememberThreadsFailed(
  error: Error,
  proving = false,
): SingleThreadReason {
  threadsFailed ??=
    error instanceof ProofOutOfMemory
      ? { code: "memory" }
      : error.message === WORKER_TIMEOUT && !proving
        ? { code: "threads-timeout" }
        : { code: "threads-error", message: error.message };
  return threadsFailed;
}

/** Proving times measured on this device, by circuit and threads (`estimatedProvingMs`). */
const TIMINGS_KEY = "seal:proof-timings";
/** The timings slot of native proofs in the SEAL app, beside the WASM thread counts. */
const NATIVE = "native";
/**
 * A cautious first estimate of a native proof, before this device has timed one: a few times
 * the desktop figures of docs/protocol/WHITEPAPER.md (Table 2, the batch client proof).
 */
const NATIVE_MS: Record<StarkProofKind, number> = {
  transact: 1_500,
  batch: 2_500,
  consolidate: 2_500,
};

/**
 * How long proving and its local check take on this device: the last proof (or benchmark) of
 * the circuit on as many threads (or natively, `"native"`), else a cautious default.
 */
export function estimatedProvingMs(
  kind: StarkProofKind,
  threads: number | typeof NATIVE,
): number {
  try {
    const saved = JSON.parse(localStorage.getItem(TIMINGS_KEY) ?? "{}")?.[
      `${kind}:${threads}`
    ];
    if (Number.isFinite(saved) && saved >= 100 && saved <= 600_000)
      return saved;
  } catch {
    // No storage, or something else in it: the default.
  }
  if (threads === NATIVE) return NATIVE_MS[kind];
  // A batch slot takes about 3.5 times a direct transact (Poseidon1 Merkle trees, blowup 2^9).
  const single =
    kind === "consolidate" ? 24_000 : kind === "batch" ? 42_000 : 12_000;
  return threads > 1 ? single / (0.75 * threads) : single;
}

function recordProvingMs(
  kind: StarkProofKind,
  threads: number | typeof NATIVE,
  ms: number,
) {
  try {
    const saved = JSON.parse(localStorage.getItem(TIMINGS_KEY) ?? "{}");
    localStorage.setItem(
      TIMINGS_KEY,
      JSON.stringify({
        ...(saved && typeof saved === "object" ? saved : {}),
        [`${kind}:${threads}`]: Math.round(ms),
      }),
    );
  } catch {
    // Without storage, the next proof uses the default estimate.
  }
}

type WorkerResult<R> = Omit<StarkProof<R>, "singleThreadReason">;
type WorkerRuntime = { threads: number; build: Build };

/** Whether a warm worker (standard memory only) can prove `kind`. */
function fits(
  worker: { threads: number; maxPages?: number },
  threads: number,
  kind: StarkProofKind,
) {
  return (
    worker.threads === threads &&
    (threads === 1 || (worker.maxPages ?? 0) >= SHARED_MEMORY_PAGES[kind])
  );
}

/**
 * One proof worker: it loads the runtime as soon as it starts (`ready`), then proves once and is
 * terminated, with the proof's memory.
 */
class ProverWorker {
  readonly ready: Promise<WorkerRuntime>;
  /** The worker's threads and build, once it reported them. */
  runtime?: WorkerRuntime;
  onRuntime?: () => void;
  onProving?: () => void;
  closed = false;
  private loaded = false;
  private worker?: Worker;
  private timer?: ReturnType<typeof setTimeout>;
  private resolveReady!: (runtime: WorkerRuntime) => void;
  private rejectReady!: (error: unknown) => void;
  private proof?: {
    resolve: (result: WorkerResult<unknown>) => void;
    reject: (error: unknown) => void;
  };

  constructor(
    readonly threads: number,
    /** The threaded worker's shared maximum, in 64 KiB pages (`sharedMemoryPages`). */
    readonly maxPages?: number,
    loadingMs = threads > 1
      ? THREADED_LOADING_TIMEOUT_MS
      : SINGLE_LOADING_TIMEOUT_MS,
  ) {
    this.ready = new Promise((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    // A warm worker nobody claimed may fail unobserved.
    this.ready.catch(() => {});
    try {
      this.worker = new Worker(`${starkProverRoot()}stark-prover.js`, {
        type: "module",
      });
    } catch {
      this.close(new ProofWorkerUnavailable("Proof worker failed to start."));
      return;
    }
    const worker = this.worker;
    worker.onerror = (event) => {
      event.preventDefault();
      this.close(
        new ProofWorkerUnavailable("Proof worker stopped unexpectedly."),
      );
    };
    worker.onmessageerror = () =>
      this.close(
        new ProofWorkerUnavailable("Could not read the proof worker’s reply."),
      );
    worker.onmessage = ({ data }) => {
      if (this.closed) return;
      if (data.error) {
        this.close(
          data.outOfMemory
            ? new ProofOutOfMemory(
                data.error,
                data.reserve ? this.maxPages : undefined,
              )
            : data.threadPoolFailed
              ? new ProofWorkerUnavailable(data.error)
              : new Error(data.error),
        );
        return;
      }
      if (data.phase === "loading" || data.phase === "ready") {
        this.runtime = { threads: data.threads, build: data.build };
        if (data.phase === "ready") {
          this.loaded = true;
          clearTimeout(this.timer);
          this.resolveReady(this.runtime);
        } else this.onRuntime?.();
        return;
      }
      if (data.phase === "proving") {
        this.onProving?.();
        return;
      }
      if (data.result) {
        const proof = this.proof;
        this.proof = undefined;
        this.close();
        proof?.resolve({
          result: data.result,
          ms: data.ms,
          memoryBytes: data.memoryBytes,
          threads: data.threads,
          build: data.build,
        });
      }
    };
    // The worker may stop responding before Rayon starts.
    this.timeout(loadingMs);
    try {
      worker.postMessage({ type: "load", pins, threads, maxPages });
    } catch (error) {
      this.close(error);
    }
  }

  private timeout(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(
      () => this.close(new ProofWorkerUnavailable(WORKER_TIMEOUT)),
      ms,
    );
  }

  /** A proof now waits on this worker: a load still running gets the normal timeout from here. */
  claim() {
    if (this.closed || this.loaded) return;
    this.timeout(
      this.threads > 1
        ? THREADED_LOADING_TIMEOUT_MS
        : SINGLE_LOADING_TIMEOUT_MS,
    );
  }

  /** Terminates the worker, including its Rayon children; a waiting proof fails with `error`. */
  close(
    error: unknown = new DOMException("Proof worker closed", "AbortError"),
  ) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    if (this.worker) {
      this.worker.onmessage =
        this.worker.onerror =
        this.worker.onmessageerror =
          null;
      this.worker.terminate();
      this.worker = undefined;
    }
    this.onRuntime = this.onProving = undefined;
    this.rejectReady(error);
    this.proof?.reject(error);
    this.proof = undefined;
  }

  /** The proof, on the loaded runtime. */
  prove<R>(kind: StarkProofKind, witness: unknown): Promise<WorkerResult<R>> {
    return new Promise((resolve, reject) => {
      if (this.closed || !this.worker) {
        reject(new ProofWorkerUnavailable("Proof worker failed to start."));
        return;
      }
      this.proof = {
        resolve: resolve as (result: WorkerResult<unknown>) => void,
        reject,
      };
      // Synchronous WASM can stop responding too.
      const provingTimeout =
        kind === "batch" ? 210_000 : kind === "consolidate" ? 120_000 : 60_000;
      this.timeout(this.threads > 1 ? provingTimeout : provingTimeout * 2);
      try {
        this.worker.postMessage({
          type: "prove",
          kind,
          witness,
          compact: mobileWebKit(),
        });
      } catch (error) {
        this.close(error);
      }
    });
  }
}

/** The worker loaded ahead of the next proof, while a page that proves is open. */
let warm: ProverWorker | undefined;
/** Pages that asked for a warm worker and have not let go. */
let holders = 0;
let releaseTimer: ReturnType<typeof setTimeout> | undefined;
let idle: (() => void) | undefined;

function startWarm() {
  if (holders === 0 || proofRunning() || (warm && !warm.closed)) return;
  const { threads } = starkProverThreading();
  const worker = new ProverWorker(
    threads,
    threads > 1 ? sharedMemoryPages() : undefined,
    Math.max(
      WARM_LOADING_TIMEOUT_MS,
      threads > 1 ? THREADED_LOADING_TIMEOUT_MS : SINGLE_LOADING_TIMEOUT_MS,
    ),
  );
  warm = worker;
  worker.ready.catch((error) => {
    if (warm !== worker) return; // Claimed by a proof, which handles it, or released.
    warm = undefined;
    if (threads > 1 && error instanceof ProofOutOfMemory) {
      // A refused size: the next smaller one, or one thread. Out of memory otherwise.
      if (error.refusedPages !== undefined) rememberRefused(error.refusedPages);
      else warnSingleThread(rememberThreadsFailed(error));
      startWarm();
    } else if (threads > 1 && error instanceof ProofWorkerUnavailable) {
      warnSingleThread(rememberThreadsFailed(error));
      startWarm();
    }
  });
}

/** `startWarm` once the page is idle; replaces a pending one. */
function startWarmWhenIdle() {
  idle?.();
  if (holders === 0) return;
  if (typeof requestIdleCallback === "function") {
    const handle = requestIdleCallback(
      () => {
        idle = undefined;
        startWarm();
      },
      { timeout: 2000 },
    );
    idle = () => cancelIdleCallback(handle);
  } else {
    const handle = setTimeout(() => {
      idle = undefined;
      startWarm();
    }, 200);
    idle = () => clearTimeout(handle);
  }
}

/**
 * Loads and compiles the prover in a worker now (the threaded build where the page may use it),
 * so the next proof starts on a warm runtime. Call it once the page is idle. A threaded worker
 * that fails is remembered and replaced by a single-threaded one. After each proof, another is
 * warmed while someone still holds it. The returned function lets go; the last to let go
 * terminates the unused worker after a short grace, so moving between pages reuses it.
 */
export function warmStarkProver(): () => void {
  // No spare worker on iOS, including the automatic replacement after a send; none in the app,
  // which proves natively.
  if (appShell || mobileWebKit()) return () => {};
  holders++;
  clearTimeout(releaseTimer);
  startWarm();
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    if (--holders > 0) return;
    idle?.();
    idle = undefined;
    clearTimeout(releaseTimer);
    releaseTimer = setTimeout(() => {
      if (holders > 0) return;
      warm?.close();
      warm = undefined;
    }, WARM_GRACE_MS);
  };
}

/** The warm worker when it fits, else a new one: never both (each holds its own memory). */
function claimWorker(threads: number, kind: StarkProofKind): ProverWorker {
  const worker = warm;
  warm = undefined;
  if (worker && !worker.closed && fits(worker, threads, kind)) {
    worker.claim();
    return worker;
  }
  worker?.close();
  return new ProverWorker(
    threads,
    threads > 1 ? sharedMemoryPages(kind) : undefined,
  );
}

async function prove<R>(
  kind: StarkProofKind,
  witness: unknown,
  progress?: StarkProgress,
  signal?: AbortSignal,
): Promise<StarkProof<R>> {
  signal?.throwIfAborted();
  proofStarted();
  idle?.();
  idle = undefined;
  try {
    // The build-time comparison itself (platform/shell.ts), so a website build drops the app's code.
    if (import.meta.env.VITE_SHELL === "app")
      return await proveInApp<R>(kind, witness, progress, signal);
    const run = () => proveInWorker<R>(kind, witness, progress, signal);
    // A second request must wait for the first worker to terminate, even across tabs.
    // Web Locks also removes a cancelled request from the queue before it allocates.
    if (mobileWebKit() && navigator.locks)
      return await navigator.locks.request(
        "seal:stark-prover",
        { signal },
        run,
      );
    return await run();
  } finally {
    proofEnded();
    startWarmWhenIdle();
  }
}

async function proveInWorker<R>(
  kind: StarkProofKind,
  witness: unknown,
  progress?: StarkProgress,
  signal?: AbortSignal,
): Promise<StarkProof<R>> {
  signal?.throwIfAborted();
  const id = crypto.randomUUID();
  const started = performance.now();
  let phase: StarkProofProgress["phase"] = "loading";
  let provingStarted: number | undefined;
  let { threads: wanted, reason } = starkProverThreading(kind);
  let threads: number | undefined;
  let build: StarkProofProgress["build"];
  const report = (message: string, status: StarkProofProgress["status"]) =>
    progress?.(message, {
      id,
      kind,
      status,
      phase,
      elapsedMs: performance.now() - started,
      provingElapsedMs:
        provingStarted === undefined
          ? undefined
          : performance.now() - provingStarted,
      estimatedComputeMs: estimatedProvingMs(kind, threads ?? wanted),
      threads,
      build,
      singleThreadReason: (threads ?? wanted) === 1 ? reason : undefined,
    });
  if (reason) warnSingleThread(reason);
  report(PROVING_MESSAGE, "generating");
  // Let the action panel paint before the proof worker starts using CPU.
  await new Promise<void>((resolve) => {
    let next: number | undefined;
    const finish = () => {
      cancelAnimationFrame(frame);
      if (next !== undefined) cancelAnimationFrame(next);
      clearTimeout(timer);
      resolve();
    };
    const frame = requestAnimationFrame(() => {
      next = requestAnimationFrame(finish);
    });
    // Background pages can throttle animation frames.
    const timer = setTimeout(finish, 100);
  });
  // A warm threaded worker may have failed meanwhile: then this proof goes to one thread too.
  ({ threads: wanted, reason } = starkProverThreading(kind));
  const attempt = async (worker: ProverWorker) => {
    const abort = () => worker.close(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    const loaded = () => {
      threads = worker.runtime!.threads;
      build = worker.runtime!.build;
      report(PROVING_MESSAGE, "generating");
    };
    try {
      signal?.throwIfAborted();
      // A warm worker has already said which build it loaded.
      if (worker.runtime) loaded();
      else worker.onRuntime = loaded;
      await worker.ready;
      worker.onProving = () => {
        phase = "proving";
        provingStarted = performance.now();
        report(PROVING_MESSAGE, "generating");
      };
      return await worker.prove<R>(kind, witness);
    } finally {
      signal?.removeEventListener("abort", abort);
      worker.close();
    }
  };
  try {
    signal?.throwIfAborted();
    let proof;
    let worker = claimWorker(wanted, kind);
    for (;;) {
      try {
        proof = await attempt(worker);
        break;
      } catch (error) {
        signal?.throwIfAborted();
        if (wanted === 1) {
          // One thread did not fit either: said plainly, not as the browser's "Out of memory".
          if (error instanceof ProofOutOfMemory)
            throw new ProofOutOfMemory(OUT_OF_MEMORY);
          throw error;
        }
        // The previous worker has been terminated, including its Rayon children.
        const proving = provingStarted !== undefined;
        phase = "loading";
        provingStarted = undefined;
        if (error instanceof ProofOutOfMemory && error.refusedPages) {
          // The browser refused this much shared memory: a smaller size that still fits.
          rememberRefused(error.refusedPages);
          const pages = sharedMemoryPages(kind);
          if (pages !== undefined) {
            report(PROVING_MESSAGE, "generating");
            worker = new ProverWorker(wanted, pages);
            continue;
          }
          reason = { code: "memory" };
        } else if (
          error instanceof ProofOutOfMemory ||
          error instanceof ProofWorkerUnavailable
        )
          reason = rememberThreadsFailed(error, proving);
        else throw error;
        warnSingleThread(reason);
        wanted = 1;
        threads = 1;
        build = "pkg";
        report(PROVING_MESSAGE, "generating");
        worker = new ProverWorker(1);
      }
    }
    signal?.throwIfAborted();
    if (provingStarted !== undefined)
      recordProvingMs(kind, proof.threads, performance.now() - provingStarted);
    report(en("Private proof generated and checked."), "complete");
    return {
      ...proof,
      singleThreadReason: proof.threads === 1 ? reason : undefined,
    };
  } catch (error) {
    report(
      signal?.aborted
        ? en("Proof generation cancelled.")
        : error instanceof ProofWorkerUnavailable &&
            error.message === WORKER_TIMEOUT
          ? WORKER_TIMEOUT
          : en("Proof generation failed."),
      "failed",
    );
    throw error;
  }
}

/**
 * A proof in the SEAL app: native, on every core, checked by the worker's verifiers before it
 * returns (apps/native/core). Cancelling stops the wait at once; the native proof, well under a
 * second on a desktop, finishes in the background and its result is dropped.
 */
async function proveInApp<R>(
  kind: StarkProofKind,
  witness: unknown,
  progress?: StarkProgress,
  signal?: AbortSignal,
): Promise<StarkProof<R>> {
  signal?.throwIfAborted();
  const id = crypto.randomUUID();
  const started = performance.now();
  let threads = Math.max(
    1,
    Math.floor(Number(navigator.hardwareConcurrency) || 1),
  );
  const report = (message: string, status: StarkProofProgress["status"]) =>
    progress?.(message, {
      id,
      kind,
      status,
      phase: "proving",
      elapsedMs: performance.now() - started,
      provingElapsedMs: performance.now() - started,
      estimatedComputeMs: estimatedProvingMs(kind, NATIVE),
      threads,
      build: "native",
    });
  report(PROVING_MESSAGE, "generating");
  try {
    const { proveNatively } = await import("./platform/native");
    const text =
      typeof witness === "string" ? witness : JSON.stringify(witness);
    const proof = await untilAborted(proveNatively<R>(kind, text), signal);
    threads = proof.threads;
    recordProvingMs(kind, NATIVE, proof.ms);
    report(en("Private proof generated and checked."), "complete");
    return {
      result: proof.result,
      ms: proof.ms,
      memoryBytes: 0,
      threads: proof.threads,
      build: "native",
    };
  } catch (error) {
    report(
      signal?.aborted
        ? en("Proof generation cancelled.")
        : en("Proof generation failed."),
      "failed",
    );
    throw error;
  }
}

/**
 * A batch slot of a transfer or withdraw witness, for a relayer's batch: `P100_BATCH`, bound to
 * `BATCH_TAG`, its proof the `ClientProof` bytes the relayer aggregates.
 */
export function proveBatch(
  witness: TransactWitness | string,
  progress?: StarkProgress,
  signal?: AbortSignal,
): Promise<StarkProof<BatchSlotResult>> {
  return prove("batch", witness, progress, signal);
}

/** A transfer or withdraw proof (`SealPool.transact` or `transactForAction`). */
export function proveTransact(
  witness: TransactWitness | string,
  progress?: StarkProgress,
  signal?: AbortSignal,
): Promise<StarkProof<TransactResult>> {
  return prove("transact", witness, progress, signal);
}

/** A consolidation of 1..8 notes of one key and one position into one. */
export function proveConsolidate(
  witness: ConsolidateWitness | string,
  progress?: StarkProgress,
  signal?: AbortSignal,
): Promise<StarkProof<ConsolidateResult>> {
  return prove("consolidate", witness, progress, signal);
}

/**
 * The prover's synchronous functions on the calling thread: `Helpers` of `@seal-pool/prover`'s
 * `loadHelpers` (crates/seal-wasm/js/prover.d.ts), with its names, arguments and encodings
 * (docs/hash-based/SPEC.md §7.1). Digests are 0x-hex bytes32, field elements arrays of canonical
 * numbers, shares decimal strings, `chainId` a bigint. None proves.
 */
export interface StarkHelpers {
  /** `pk` of the account of the 24 recovery words; the same on every pool. */
  accountPk(words: string): string;
  /**
   * A note secret of `kind` (a `blind`, or for `payment.rho` a pending payment's `rho`), 7
   * elements. `nonce` is 16 bytes of hex for `deposit.rho` and `request.rho`, else the action's
   * first nullifier; `index` is the output slot for `output.rho`, else 0.
   */
  noteSecret(
    words: string,
    chainId: bigint,
    pool: string,
    kind: NoteSecretKind,
    nonce: string,
    index: number,
  ): number[];
  /** The precommitment a payment request hands to a payer, from its 16-byte request nonce. */
  requestPre(
    words: string,
    chainId: bigint,
    pool: string,
    nonce: string,
  ): string;
  /** `pre` of a key and a blinding (§1.4). */
  precommitment(pk: string, blind: number[]): string;
  /** A pending payment's precommitment (§1.7). */
  pendPre(recipientPk: string, refundPk: string, rho: number[]): string;
  /** `cm` of `shares` (decimal) of a position (`token | mode << 160`) to a `pre` or `pendPre`. */
  noteCommitment(position: string, shares: string, pre: string): string;
  /** An ordinary note's nullifier at leaf `index` (§1.5). */
  nullifier(sk: number[], cm: string, index: number, scope: number[]): string;
  /** A pending note's nullifier, the same for a claim and a refund (§1.7). */
  pendingNullifier(
    pendPre: string,
    cm: string,
    index: number,
    scope: number[],
  ): string;
  /** The pool's five scope elements (§1.6). */
  scope(chainId: bigint, pool: string): number[];
  /** A deposit precommitment of the account of `words`, with its `depositHint`. */
  depositNote(words: string, chainId: bigint, pool: string): NoteFile;
  /** The account's notes from its words and the pool's decoded logs (a `RebuildLogs` text). */
  rebuild(
    words: string,
    chainId: bigint,
    pool: string,
    logsJson: string,
  ): Rebuilt;
  /** Whether `TransactVerifierP100T` accepts the proof with its 76 public values (§5.7). */
  verifyTransact(proof: string, publicValues: number[]): boolean;
  /** Whether `ConsolidateVerifierP100T` accepts the proof with its 93 public values (§5.7). */
  verifyConsolidate(proof: string, publicValues: number[]): boolean;
  /** Whether a batch slot's `ClientProof` bytes prove exactly its 76 public values (§A.1). */
  verifyBatch(proof: string, publicValues: number[]): boolean;
  /**
   * A new, empty pool tree, kept between proofs: it gives each witness its `root` and the inputs'
   * `paths` instead of every leaf (§7.2).
   */
  PoolTree: new () => {
    readonly length: number;
    append(leaves: string[]): void;
    membership(leaves: number, indices: number[]): Membership;
    free(): void;
  };
  /** The root and paths of a key proof's tree, which holds only its notes (§4.16). */
  sparseMembership(indices: number[], cms: string[]): Membership;
}

async function checkedRuntime(path: string): Promise<ArrayBuffer> {
  const pin = (pins as Record<string, { bytes: number; sha256: string }>)[path];
  const response = await fetch(`${starkProverRoot()}${path}`);
  if (!response.ok) throw new Error("The prover runtime is unavailable");
  const bytes = await response.arrayBuffer();
  const digest = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
  if (bytes.byteLength !== pin.bytes || digest !== pin.sha256)
    throw new Error("The prover runtime differs from its pin");
  return bytes;
}

let helpers: Promise<StarkHelpers> | undefined;
/** Loads the single-threaded runtime once; its functions are synchronous afterwards. */
export function loadHelpers(signal?: AbortSignal): Promise<StarkHelpers> {
  helpers ??= (async () => {
    const bytes = await checkedRuntime("pkg/seal_wasm_bg.wasm");
    // An absolute URL: Vite's development server leaves it to the browser.
    const url = new URL(`${starkProverRoot()}pkg/seal_wasm.js`, location.href)
      .href;
    const seal = await import(/* @vite-ignore */ url);
    await seal.default({ module_or_path: await WebAssembly.compile(bytes) });
    return {
      accountPk: seal.accountPk,
      noteSecret: seal.noteSecret,
      requestPre: seal.requestPre,
      precommitment: seal.precommitment,
      pendPre: seal.pendPre,
      noteCommitment: seal.noteCommitment,
      nullifier: seal.nullifier,
      pendingNullifier: seal.pendingNullifier,
      scope: seal.scope,
      depositNote: seal.depositNote,
      rebuild: seal.rebuild,
      verifyTransact: seal.verifyTransact,
      verifyConsolidate: seal.verifyConsolidate,
      verifyBatch: seal.verifyBatch,
      PoolTree: seal.PoolTree,
      sparseMembership: seal.sparseMembership,
    } satisfies StarkHelpers;
  })();
  helpers.catch(() => {
    helpers = undefined;
  });
  return untilAborted(helpers, signal);
}
