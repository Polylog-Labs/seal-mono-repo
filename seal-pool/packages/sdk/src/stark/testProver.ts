/**
 * The pinned Node prover for the SDK's tests and scripts: the single-threaded build of
 * `releases/prover/seal-wasm/pkg` (what `@seal-pool/prover/node` instantiates), loaded from the
 * repository so no Rust build is needed. Not exported by the package.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { StarkHelpers } from "./types.js";

/** The repository root, from this file in `src/stark` or `dist/stark`. */
export const REPOSITORY = fileURLToPath(
  new URL("../../../../../", import.meta.url),
);

export interface NodeProver extends StarkHelpers {
  proveTransact(witness: string): unknown;
  proveBatch(witness: string): unknown;
  proveConsolidate(witness: string): unknown;
}

let loaded: Promise<NodeProver> | undefined;
export function loadNodeProver(): Promise<NodeProver> {
  loaded ??= (async () => {
    const pkg = `${REPOSITORY}releases/prover/seal-wasm/pkg/`;
    const wasm = (await import(
      pathToFileURL(`${pkg}seal_wasm.js`).href
    )) as NodeProver & {
      initSync(options: { module: Uint8Array }): unknown;
    };
    wasm.initSync({ module: readFileSync(`${pkg}seal_wasm_bg.wasm`) });
    return wasm;
  })();
  return loaded;
}

/** The pool's root over `leaves`, as a witness names it: from a new `PoolTree`. */
export function treeRoot(
  helpers: Pick<StarkHelpers, "PoolTree">,
  leaves: readonly string[],
): string {
  const tree = new helpers.PoolTree();
  try {
    tree.append([...leaves]);
    return tree.membership(leaves.length, []).root;
  } finally {
    tree.free();
  }
}
