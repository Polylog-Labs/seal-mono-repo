/**
 * The root and the inputs' paths of a proof's witness (SPEC §7.2, #370), from a tree of the pool's
 * leaves kept between proofs: the prover's `PoolTree`, one per helpers and pool. A proof appends
 * only the leaves since the last one, and its witness holds 32 siblings per input however large
 * the pool grows. The tree's root is checked against the root the proof must name before
 * anything is proved.
 */
import type { Membership, PoolTree, StarkHelpers } from "./types.js";

/** Leaves appended between yields to the event loop: some tens of milliseconds of hashing. */
const CHUNK = 8192;

interface Kept {
  tree: PoolTree;
  /** The tree's last leaf: a history without it at that index is another history. */
  last?: string;
  /** Calls on the tree run one at a time. */
  queue: Promise<unknown>;
}
const kept = new WeakMap<object, Map<string, Kept>>();

const lower = (s: string) => s.toLowerCase();
const nextTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Drop the tree for an empty one. A tree whose memory ran out may refuse even `free`. */
function reset(helpers: Pick<StarkHelpers, "PoolTree">, e: Kept) {
  try {
    e.tree.free();
  } catch {
    // The helpers' memory keeps it until the page reloads.
  }
  e.last = undefined;
  e.tree = new helpers.PoolTree();
}

/**
 * The root of the first `root.leaves` of the pool's `leaves` and the path of each of `indices`
 * under it, for a proof that must name `root.root`. The tree of `pool` (one key per pool, such
 * as its chain and address) that `helpers` keep takes the leaves it lacks; when these leaves do
 * not continue it, or its root differs, it is built again from them, and a root that still
 * differs is the logs' fault. A tree that fails is dropped, so the next proof builds another.
 * `signal` stops a build between chunks with its reason and keeps the leaves already added.
 */
export function poolMembership(
  helpers: Pick<StarkHelpers, "PoolTree">,
  pool: string,
  leaves: readonly string[],
  root: { root: string; leaves: number },
  indices: number[],
  signal?: AbortSignal,
): Promise<Membership> {
  let trees = kept.get(helpers);
  if (!trees) kept.set(helpers, (trees = new Map()));
  let entry = trees.get(pool);
  if (!entry) {
    entry = { tree: new helpers.PoolTree(), queue: Promise.resolve() };
    trees.set(pool, entry);
  }
  const e = entry;
  const run = e.queue.then(() => membership(helpers, e, leaves, root, indices, signal));
  e.queue = run.catch(() => undefined);
  return run;
}

async function membership(
  helpers: Pick<StarkHelpers, "PoolTree">,
  e: Kept,
  leaves: readonly string[],
  root: { root: string; leaves: number },
  indices: number[],
  signal?: AbortSignal,
): Promise<Membership> {
  signal?.throwIfAborted();
  const count = root.leaves;
  if (count > leaves.length)
    throw new Error("A root over leaves this history has not read");
  /** Run one call on the tree. If it throws, the tree may be unusable: start another. */
  const onTree = <T>(call: (tree: PoolTree) => T): T => {
    try {
      return call(e.tree);
    } catch (error) {
      reset(helpers, e);
      throw error;
    }
  };
  for (let again = false; ; again = true) {
    let from = onTree((tree) => tree.length);
    const other =
      from > 0 && from <= leaves.length && leaves[from - 1] !== e.last;
    if (again || other) {
      reset(helpers, e);
      from = 0;
    }
    for (let at = from; at < count; ) {
      const end = Math.min(count, at + CHUNK);
      onTree((tree) => tree.append(leaves.slice(at, end)));
      e.last = leaves[end - 1];
      at = end;
      if (at < count) {
        await nextTask();
        signal?.throwIfAborted();
      }
    }
    const m = onTree((tree) => tree.membership(count, indices));
    if (lower(m.root) === lower(root.root)) return m;
    if (from === 0)
      throw new Error("The pool's root does not match its logs: sync again");
  }
}
