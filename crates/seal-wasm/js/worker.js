// The seal prover in a Web Worker (docs/SPEC.md §7): WASM off the main thread. In a cross-origin
// isolated page (COOP same-origin, COEP require-corp) it loads the multi-threaded package
// (pkg-threads, a wasm-bindgen-rayon pool of navigator.hardwareConcurrency workers); otherwise
// the single-threaded one (pkg). Messages in: {id, kind: "transact" | "batch" | "consolidate", witness:
// JSON text}. Messages out: {id, ok: true, result, ms, memoryBytes, threads} or {id, ok: false,
// error}. `memoryBytes` is the WASM linear memory after the proof: it never shrinks, so it is
// the prover's peak heap (all threads share it).
const threads = self.crossOriginIsolated === true ? navigator.hardwareConcurrency || 1 : 1;

const ready = (async () => {
  const seal = await import(threads > 1 ? "./pkg-threads/seal_wasm.js" : "./pkg/seal_wasm.js");
  const wasm = await seal.default();
  if (threads > 1) await seal.initThreadPool(threads);
  return { seal, wasm };
})();

self.onmessage = async ({ data: { id, kind, witness } }) => {
  try {
    const { seal, wasm } = await ready;
    const prove =
      kind === "consolidate" ? seal.proveConsolidate : kind === "batch" ? seal.proveBatch : seal.proveTransact;
    const t = performance.now();
    const result = prove(witness);
    const ms = performance.now() - t;
    self.postMessage({ id, ok: true, result, ms, memoryBytes: wasm.memory.buffer.byteLength, threads });
  } catch (e) {
    self.postMessage({ id, ok: false, error: String(e && e.message ? e.message : e) });
  }
};
