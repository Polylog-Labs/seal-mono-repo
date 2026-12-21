// A proof's witness names the pool by its root and the inputs' paths, from a tree kept between
// proofs (#370): the same size whatever the pool holds, appended to as the pool grows, built again
// when the history changes, and refused when its root is not the one the proof must name.
import { describe, expect, it } from "vitest";
import { loadNodeProver } from "./testProver.js";
import { poolMembership } from "./poolTree.js";
import type { StarkHelpers } from "./types.js";

const h = await loadNodeProver();
const hex = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const leavesOf = (n: number, base = 0x1000) =>
  Array.from({ length: n }, (_, i) => hex(base + i));

/** The root of `leaves`, from a fresh tree. */
const rootOf = (leaves: string[]) => {
  const tree = new h.PoolTree();
  tree.append(leaves);
  const { root } = tree.membership(leaves.length, []);
  tree.free();
  return root;
};

/** Helpers whose trees count how many leaves they hash. */
function counting() {
  const appended: number[] = [];
  class Counted extends h.PoolTree {
    append(leaves: string[]) {
      appended.push(leaves.length);
      super.append(leaves);
    }
  }
  return { helpers: { PoolTree: Counted } as Pick<StarkHelpers, "PoolTree">, appended };
}

describe("a proof's root and paths", () => {
  it("are the same size whatever the pool holds", async () => {
    const sizes: number[] = [];
    for (const n of [4, 1_000, 40_000]) {
      const leaves = leavesOf(n);
      const m = await poolMembership(h, `size-${n}`, leaves, { root: rootOf(leaves), leaves: n }, [1, n - 1]);
      expect(m.paths.map((p) => p.length)).toEqual([32, 32]);
      sizes.push(JSON.stringify(m).length);
    }
    expect(new Set(sizes).size).toBe(1);
  }, 60_000);

  it("prove a note against a root over fewer leaves than the tree holds", async () => {
    const leaves = leavesOf(300);
    await poolMembership(h, "prefix", leaves, { root: rootOf(leaves), leaves: 300 }, [0]);
    const older = leaves.slice(0, 77);
    const m = await poolMembership(h, "prefix", leaves, { root: rootOf(older), leaves: 77 }, [76]);
    const fresh = new h.PoolTree();
    fresh.append(older);
    expect(m).toEqual(fresh.membership(77, [76]));
    fresh.free();
  });

  it("append only the leaves since the last proof, in chunks", async () => {
    const { helpers, appended } = counting();
    const leaves = leavesOf(20_000);
    await poolMembership(helpers, "pool", leaves.slice(0, 100), { root: rootOf(leaves.slice(0, 100)), leaves: 100 }, [5]);
    await poolMembership(helpers, "pool", leaves, { root: rootOf(leaves), leaves: 20_000 }, [5, 19_999]);
    expect(appended).toEqual([100, 8192, 8192, 3516]);
    // Another pool has its own tree.
    await poolMembership(helpers, "other", leaves.slice(0, 3), { root: rootOf(leaves.slice(0, 3)), leaves: 3 }, [0]);
    expect(appended.at(-1)).toBe(3);
  });

  it("are built again when the history changed, and refused when the logs hold another root", async () => {
    const { helpers, appended } = counting();
    const first = leavesOf(50);
    await poolMembership(helpers, "pool", first, { root: rootOf(first), leaves: 50 }, [0]);
    // A reorganisation replaced the last leaves: the tree starts again from the new history.
    const replaced = [...first.slice(0, 40), ...leavesOf(20, 0x9000)];
    const m = await poolMembership(helpers, "pool", replaced, { root: rootOf(replaced), leaves: 60 }, [59]);
    expect(m.root).toBe(rootOf(replaced));
    expect(appended).toEqual([50, 60]);
    // A leaf before the tree's last differs: only the root shows it, and the tree is built again.
    const earlier = [...replaced];
    earlier[3] = hex(0x7777);
    await poolMembership(helpers, "pool", earlier, { root: rootOf(earlier), leaves: 60 }, [3]);
    expect(appended).toEqual([50, 60, 60]);
    await expect(
      poolMembership(helpers, "pool", earlier, { root: rootOf(first), leaves: 50 }, [3]),
    ).rejects.toThrow("does not match its logs: sync again");
    await expect(
      poolMembership(helpers, "pool", earlier, { root: rootOf(earlier), leaves: 61 }, [3]),
    ).rejects.toThrow("has not read");
  });

  it("run one at a time on one tree", async () => {
    const { helpers, appended } = counting();
    const leaves = leavesOf(30_000);
    const root = { root: rootOf(leaves), leaves: 30_000 };
    const [a, b] = await Promise.all([
      poolMembership(helpers, "pool", leaves, root, [1]),
      poolMembership(helpers, "pool", leaves, root, [2]),
    ]);
    expect(a.root).toBe(b.root);
    expect(appended.reduce((x, y) => x + y)).toBe(30_000);
  });
});
