// The prover in Node (docs/SPEC.md §7): the single-threaded build (pkg/) instantiated
// synchronously; each call proves on the calling thread. For tests, scripts and services; a page
// uses createProver (prover.js) instead. Also the synchronous helpers (keys, commitments,
// nullifiers, scope; SPEC §1.2-§1.7), the pool's tree for witnesses (`PoolTree`,
// `sparseMembership`; SPEC §7.2) and the native verifiers (SPEC §5.7), which never prove.
import { readFileSync } from "node:fs";
import {
  PoolTree,
  accountPk,
  depositNote,
  initSync,
  noteCommitment,
  noteSecret,
  nullifier,
  pendPre,
  pendingNullifier,
  precommitment,
  proveBatch,
  proveConsolidate,
  proveTransact,
  rebuild,
  requestPre,
  scope,
  sparseMembership,
  verifyBatch,
  verifyConsolidate,
  verifyTransact,
} from "./pkg/seal_wasm.js";

initSync({ module: readFileSync(new URL("./pkg/seal_wasm_bg.wasm", import.meta.url)) });

export {
  PoolTree,
  accountPk,
  depositNote,
  noteCommitment,
  noteSecret,
  nullifier,
  pendPre,
  pendingNullifier,
  precommitment,
  proveBatch,
  proveConsolidate,
  proveTransact,
  rebuild,
  requestPre,
  scope,
  sparseMembership,
  verifyBatch,
  verifyConsolidate,
  verifyTransact,
};
