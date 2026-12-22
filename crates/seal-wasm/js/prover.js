// A promise API over worker.js (docs/SPEC.md §7):
//   import { createProver } from "@seal-pool/prover";
//   const prover = createProver();
//   const { result, ms, memoryBytes, threads } = await prover.proveTransact(witness);
// `result` is a TransactResult / ConsolidateResult (types.d.ts); submit `result.calldata` to the
// pool (`result.method`), or call `TransactVerifierP100T.verify(result.proof, result.publicValues)`.
// `proveBatch` proves the same witness as a batch slot for a relayer's batch (`BatchSlotResult`).
// Without `workerUrl` the worker is this package's worker.js, written as
// `new Worker(new URL("./worker.js", import.meta.url))` so bundlers (Vite, webpack) emit it and
// the WASM builds it loads; pass a URL to serve the worker from elsewhere.
//
// The synchronous helpers (keys, commitments, nullifiers, scope; SPEC §1.2-§1.7), with
// `depositNote`, `rebuild`, the pool's tree for witnesses (`PoolTree`, `sparseMembership`; SPEC
// §7.2) and the native verifiers (`verifyTransact`, `verifyConsolidate`, `verifyBatch`; SPEC
// §5.7), never prove, so they run on the calling thread:
//   const seal = await loadHelpers();
//   const cm = seal.noteCommitment(position, shares, seal.requestPre(words, chainId, pool, nonce));
// They load the single-threaded build (pkg/) once; pass `wasm` (a URL, the bytes or a compiled
// module) to load it from elsewhere.
let helpers;
export function loadHelpers(wasm) {
  helpers ??= (async () => {
    const seal = await import("./pkg/seal_wasm.js");
    await seal.default(wasm === undefined ? undefined : { module_or_path: wasm });
    const {
      PoolTree,
      accountPk,
      depositNote,
      noteCommitment,
      noteSecret,
      nullifier,
      pendPre,
      pendingNullifier,
      precommitment,
      rebuild,
      requestPre,
      scope,
      sparseMembership,
      verifyBatch,
      verifyConsolidate,
      verifyTransact,
    } = seal;
    return {
      PoolTree,
      accountPk,
      depositNote,
      noteCommitment,
      noteSecret,
      nullifier,
      pendPre,
      pendingNullifier,
      precommitment,
      rebuild,
      requestPre,
      scope,
      sparseMembership,
      verifyBatch,
      verifyConsolidate,
      verifyTransact,
    };
  })();
  return helpers;
}

export function createProver(workerUrl) {
  const worker = workerUrl
    ? new Worker(workerUrl, { type: "module" })
    : new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
  const pending = new Map();
  let next = 0;
  worker.onmessage = ({ data }) => {
    const p = pending.get(data.id);
    pending.delete(data.id);
    if (data.ok) p.resolve(data);
    else p.reject(new Error(data.error));
  };
  worker.onerror = (e) => {
    for (const p of pending.values()) p.reject(new Error(e.message || "worker error"));
    pending.clear();
  };
  const call = (kind, witness) =>
    new Promise((resolve, reject) => {
      const id = next++;
      pending.set(id, { resolve, reject });
      worker.postMessage({ id, kind, witness: typeof witness === "string" ? witness : JSON.stringify(witness) });
    });
  return {
    proveTransact: (witness) => call("transact", witness),
    proveBatch: (witness) => call("batch", witness),
    proveConsolidate: (witness) => call("consolidate", witness),
    terminate: () => worker.terminate(),
  };
}
