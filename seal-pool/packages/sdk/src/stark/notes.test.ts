// A commitment at several leaves is several notes: equal-amount deposits to one deposit address,
// or two equal payments to one request, each insert the same commitment.
import { describe, expect, it } from "vitest";
import { JsonRpcProvider } from "ethers";
import { loadNodeProver } from "./testProver.js";
import { PositionWallet, emptyPositionWalletState } from "./wallet.js";
import type { PoolView } from "./history.js";

const h = await loadNodeProver();
const WORDS =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";
const CHAIN = 11155111n;
const POOL = "0x00000000000000000000000000000000000000a1";
const USDC = {
  id: "0x0000000000000000000000000000000000000000000000000000000000000011",
  token: "0x0000000000000000000000000000000000000011",
  mode: 0,
  symbol: "USDC",
  decimals: 6,
} as const;
const BLIND = [1, 2, 3, 4, 5, 6, 7];

function wallet() {
  const state = emptyPositionWalletState(CHAIN, POOL);
  const w = new PositionWallet({
    chainId: CHAIN,
    pool: POOL,
    deploymentBlock: 0,
    positions: [USDC as never],
    rpc: new JsonRpcProvider("http://127.0.0.1:1"),
    words: WORDS,
    helpers: h as never,
    prove: (() => {
      throw new Error("no proofs here");
    }) as never,
    state,
    save: async () => {},
  });
  const cm = h.noteCommitment(USDC.id, "30", h.precommitment(w.pk, BLIND));
  state.notes.push({
    position: USDC.id,
    shares: "30",
    cm,
    blind: BLIND,
    source: "received",
  });
  return { w, cm };
}

const view = (cm: string, leaves: number[], spent: string[] = []) =>
  ({
    time: 1,
    positions: [USDC.id],
    rebuildLogs: () => ({ positions: [USDC.id], logs: [] }),
    indicesOf: (c: string) =>
      c.toLowerCase() === cm.toLowerCase() ? leaves : [],
    isSpent: (nf: string) => spent.includes(nf.toLowerCase()),
  }) as unknown as PoolView;

describe("one stored note's commitment at several leaves", () => {
  it("lists a note at every leaf, each with its own nullifier", () => {
    const { w, cm } = wallet();
    const notes = w.notes(view(cm, [3, 7]));
    expect(notes.map((n) => n.index)).toEqual([3, 7]);
    expect(new Set(notes.map((n) => n.nf)).size).toBe(2);
  });

  it("spends one leaf and keeps the other spendable", () => {
    const { w, cm } = wallet();
    const [, seven] = w.notes(view(cm, [3, 7]));
    const spendable = w.spendable(view(cm, [3, 7], [seven.nf]), USDC.id);
    expect(spendable.map((n) => n.index)).toEqual([3]);
  });
});
