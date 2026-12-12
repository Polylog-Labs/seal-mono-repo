/*
 * The hash-based prover in a module Web Worker: one proof, then the page terminates it.
 * Secrets stay in this browser worker. No proving service receives the witness.
 *
 * A cross-origin isolated page (COOP same-origin, COEP require-corp) gets the WASM-threads build
 * on a wasm-bindgen-rayon pool sized by the app; any other page, such as
 * an IPFS gateway that sets no headers, the single-threaded build. The page sends the pins of
 * releases/prover/seal-wasm/manifest.json, and the runtime's bytes are checked against them
 * before they are compiled.
 *
 * The worker loads the runtime beside itself: the build serves both under /prover/<version>/
 * (scripts/build/stark-prover-version.ts), so a page open across a deploy gets its own pair.
 *
 * The threaded build's shared memory is made here, with the maximum the page asks for
 * (`maxPages`, 64 KiB pages). A shared memory can't move, so the browser reserves its whole
 * maximum up front; the build declares 4 GiB, which iOS (a Home Screen web app above all) refuses.
 * The page requests a smaller maximum on iOS and selects compact proving even on one thread.
 * A reservation the browser refuses,
 * and an allocation that fails while proving, are reported as `outOfMemory` (`reserve` for the
 * first) so the page can retry.
 *
 * The page may load the runtime ahead of the proof (src/stark-prover.ts warms one worker in the
 * background), so loading and proving are two messages:
 * In:  {type: "load", pins: {path: {bytes, sha256}}, threads, maxPages}, then
 *      {type: "prove", kind: "transact" | "batch" | "consolidate", witness, compact}
 * Out: {phase: "loading", threads, build}, {phase: "ready", threads, build, maxPages}, then
 *      {phase: "proving", threads, build} and {result, ms, memoryBytes, threads, build}; or
 *      {error, threadPoolFailed?, outOfMemory?, reserve?} at any point. The WASM memory never
 *      shrinks, so memoryBytes is the proof's peak heap (all threads share it). The worker
 *      verifies each proof locally.
 */
type Pin = { bytes: number; sha256: string };
type Runtime = {
  // The wasm-bindgen module of the build.
  seal: any;
  memory: WebAssembly.Memory;
  threads: number;
  build: "pkg" | "pkg-threads";
  /** The shared memory's maximum, in 64 KiB pages; none for the single-threaded build. */
  maxPages?: number;
};

const hex = (buffer: ArrayBuffer) =>
  Array.from(new Uint8Array(buffer), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");

class ThreadPoolFailed extends Error {}
/** The browser refused memory: the shared reservation (`reserve`), or an allocation while proving. */
class OutOfMemory extends Error {
  constructor(
    message: string,
    readonly reserve = false,
  ) {
    super(message);
  }
}
/** The most a page may ask for: all of wasm32. */
const MAX_PAGES = 65536;

/** An allocation that failed: the browser's RangeError, or Rust's abort (a WASM trap). */
function outOfMemory(error: unknown) {
  return (
    error instanceof RangeError ||
    error instanceof WebAssembly.RuntimeError ||
    /memory|alloc/i.test(error instanceof Error ? error.message : String(error))
  );
}

/** The memory the module imports: its minimum pages, from the import section. */
function importedMemoryMinimum(bytes: ArrayBuffer): number {
  const view = new Uint8Array(bytes);
  let at = 8;
  const leb = () => {
    let value = 0;
    let shift = 0;
    for (;;) {
      const byte = view[at++];
      value += (byte & 0x7f) * 2 ** shift;
      shift += 7;
      if (!(byte & 0x80)) return value;
    }
  };
  const name = () => {
    const length = leb();
    at += length;
  };
  const limits = () => {
    const flags = view[at++];
    const min = leb();
    if (flags & 1) leb();
    return min;
  };
  while (at < view.length) {
    const id = view[at++];
    const size = leb();
    const end = at + size;
    if (id === 2) {
      for (let count = leb(); count > 0; count--) {
        name();
        name();
        const kind = view[at++];
        if (kind === 0) leb();
        else if (kind === 1) {
          at++;
          limits();
        } else if (kind === 2) return limits();
        else if (kind === 3) at += 2;
        else if (kind === 4) {
          at++;
          leb();
        } else break;
      }
      break;
    }
    at = end;
  }
  throw new Error("The prover runtime imports no memory");
}

async function load(
  pins: Record<string, Pin>,
  requestedThreads: number,
  requestedPages: number,
): Promise<Runtime> {
  if (typeof self.crypto?.getRandomValues !== "function")
    throw new Error("Secure browser randomness is unavailable");
  const threads =
    self.crossOriginIsolated === true &&
    typeof SharedArrayBuffer === "function" &&
    Number.isSafeInteger(requestedThreads)
      ? Math.max(
          1,
          Math.min(requestedThreads, navigator.hardwareConcurrency || 1),
        )
      : 1;
  const build = threads > 1 ? "pkg-threads" : "pkg";
  self.postMessage({ phase: "loading", threads, build });
  const pin = pins?.[`${build}/seal_wasm_bg.wasm`];
  if (!pin) throw new Error("The prover runtime has no pin");
  const response = await fetch(
    new URL(`${build}/seal_wasm_bg.wasm`, import.meta.url),
  );
  if (!response.ok) throw new Error("The prover runtime is unavailable");
  const bytes = await response.arrayBuffer();
  if (
    bytes.byteLength !== pin.bytes ||
    hex(await crypto.subtle.digest("SHA-256", bytes)) !== pin.sha256
  )
    throw new Error("The prover runtime differs from its pin");
  const seal = await import(
    new URL(`${build}/seal_wasm.js`, import.meta.url).href
  );
  let memory: WebAssembly.Memory | undefined;
  let maxPages: number | undefined;
  if (threads > 1) {
    maxPages =
      Number.isSafeInteger(requestedPages) && requestedPages > 0
        ? Math.min(requestedPages, MAX_PAGES)
        : MAX_PAGES;
    try {
      memory = new WebAssembly.Memory({
        initial: importedMemoryMinimum(bytes),
        maximum: maxPages,
        shared: true,
      });
    } catch (error) {
      if (error instanceof RangeError)
        throw new OutOfMemory(
          `The browser refused ${maxPages / 16} MiB of shared memory`,
          true,
        );
      throw error;
    }
  }
  const wasm = await seal.default({
    module_or_path: await WebAssembly.compile(bytes),
    memory,
  });
  if (threads > 1) {
    try {
      await seal.initThreadPool(threads);
    } catch {
      throw new ThreadPoolFailed("Proof worker threads failed to start.");
    }
  }
  return { seal, memory: wasm.memory, threads, build, maxPages };
}

let runtime: Promise<Runtime> | undefined;
let proved = false;

self.onmessage = async ({ data }: MessageEvent) => {
  try {
    if (data?.type === "load") {
      runtime ??= load(data.pins, data.threads, data.maxPages);
      const { threads, build, maxPages } = await runtime;
      self.postMessage({ phase: "ready", threads, build, maxPages });
      return;
    }
    if (data?.type !== "prove") throw new Error("Unknown prover message");
    const { kind, witness } = data as { kind: string; witness: unknown };
    const compact = data.compact === true;
    if (kind !== "transact" && kind !== "batch" && kind !== "consolidate")
      throw new Error("Unknown proof kind");
    if (!runtime) throw new Error("The prover runtime is not loaded");
    if (proved) throw new Error("This prover worker has already proved");
    proved = true;
    const witnessText =
      typeof witness === "string" ? witness : JSON.stringify(witness);
    if (typeof witnessText !== "string")
      throw new Error("Invalid proof witness");
    const { seal, memory, threads, build } = await runtime;
    self.postMessage({ phase: "proving", threads, build });
    const started = performance.now();
    let result;
    try {
      result =
        kind === "consolidate"
          ? seal.proveConsolidate(witnessText, compact)
          : kind === "batch"
            ? seal.proveBatch(witnessText, compact)
            : seal.proveTransact(witnessText, compact);
    } catch (error) {
      if (outOfMemory(error))
        throw new OutOfMemory(
          error instanceof Error ? error.message : String(error),
        );
      throw error;
    }
    const ms = performance.now() - started;
    // The relayer's native verifier, which accepts exactly what the pool's verifier accepts (a
    // batch slot: the aggregator's check of its client proof).
    const verify =
      kind === "consolidate"
        ? seal.verifyConsolidate
        : kind === "batch"
          ? seal.verifyBatch
          : seal.verifyTransact;
    if (!verify(result.proof, result.publicValues))
      throw new Error("Local proof verification failed");
    self.postMessage({
      result,
      ms,
      memoryBytes: memory.buffer.byteLength,
      threads,
      build,
    });
  } catch (error) {
    self.postMessage({
      error: error instanceof Error ? error.message : String(error),
      ...(error instanceof ThreadPoolFailed ? { threadPoolFailed: true } : {}),
      ...(error instanceof OutOfMemory
        ? { outOfMemory: true, ...(error.reserve ? { reserve: true } : {}) }
        : {}),
    });
  }
};
