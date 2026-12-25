/**
 * The pool history a device keeps between syncs (`PoolHistory`, docs/protocol/ACCOUNT_STATE.md): an
 * RPC that answers with no block for the kept one doesn't cost every log since the deployment, and a
 * kept history whose root check fails is read again.
 */
import { Log, type Provider, ZeroHash, toBeHex } from "ethers";
import { expect, it, vi } from "vitest";
import { SEAL_POOL } from "./abi.js";
import { PoolHistory, memoryHistoryStore } from "./history.js";
import { loadNodeProver } from "./testProver.js";
import { PositionWallet } from "./wallet.js";
import type { PoolView } from "./history.js";
import { nodeProve, type Membership } from "./types.js";

const h = await loadNodeProver();
const WORDS = "abandon ".repeat(23) + "art";
const POOL = toBeHex(0xabc, 20);
const START = 100;
const word = (n: number) => toBeHex(n, 32);

/** A provider over deposits of `commitments`, one a block from START. */
function rpc(head: { number: number }, commitments: string[]) {
  const behind = { reads: 0 };
  const provider = {} as Provider;
  const logs = commitments.map(
    (cm, leaf) =>
      new Log(
        {
          ...SEAL_POOL.encodeEventLog(SEAL_POOL.getEvent("Deposit")!, [
            7,
            cm,
            leaf,
            50,
            500,
            ZeroHash,
          ]),
          address: POOL,
          blockNumber: START + leaf,
          blockHash: word(START + leaf),
          transactionIndex: 0,
          transactionHash: word(9_000_000 + leaf),
          index: 0,
          removed: false,
        },
        provider,
      ),
  );
  const getLogs = vi.fn(
    async ({ fromBlock, toBlock }: { fromBlock: number; toBlock: number }) =>
      logs.filter(
        (log) => log.blockNumber >= fromBlock && log.blockNumber <= toBlock,
      ),
  );
  const getBlock = vi.fn(async (tag: number | string) => {
    if (typeof tag === "string" && tag !== "latest") return null;
    // A node behind the block: eth_getBlockByNumber answers null, which is not an error.
    if (tag !== "latest" && behind.reads > 0) return behind.reads--, null;
    const number = tag === "latest" ? head.number : tag;
    return {
      number,
      hash: word(number),
      timestamp: 1_700_000_000 + Math.floor(number / 5),
    };
  });
  return {
    provider: Object.assign(provider, { getLogs, getBlock }),
    getLogs,
    behind,
  };
}
const commitments = (n: number) =>
  Array.from({ length: n }, (_, i) =>
    h.noteCommitment(
      word(7),
      String(500 + i),
      h.depositNote(WORDS, 8453n, POOL).pre!,
    ),
  );

it("a null answer for the kept block keeps the kept history", async () => {
  const head = { number: START + 30 * 432_000 }; // 30 days of Base blocks
  const { provider, getLogs, behind } = rpc(head, commitments(3));
  const history = new PoolHistory({
    chainId: 8453,
    pool: POOL,
    deploymentBlock: START,
    provider,
  });
  const sync = async () => {
    getLogs.mockClear();
    await history.sync();
    return getLogs.mock.calls.length;
  };
  expect(await sync()).toBeGreaterThan(200);
  head.number += 75; // 15 s
  expect(await sync()).toBe(1);
  // One null answer: asked again, and only the new blocks are read.
  head.number += 75;
  behind.reads = 1;
  expect(await sync()).toBe(1);
  // A node that stays behind: the sync fails and the kept history stays for the next one.
  head.number += 75;
  behind.reads = 10;
  await expect(history.sync()).rejects.toThrow(/behind/);
  behind.reads = 0;
  expect(await sync()).toBe(1);
  expect((await history.sync()).leaves).toHaveLength(3);
});

it("a root the kept logs don't give drops them: the next sync reads every log again", async () => {
  const head = { number: START + 5_000 };
  const honest = commitments(3);
  const altered = [commitments(1)[0], honest[1], honest[2]];
  // The browser keeps one history per chain and pool (seal-history-store.ts), whatever the RPC.
  const store = memoryHistoryStore();
  const lying = new PoolHistory({
    chainId: 8453,
    pool: POOL,
    deploymentBlock: START,
    provider: rpc(head, altered).provider,
    store,
  });
  await lying.sync();
  // Settings → RPC connection: another RPC, which answers truthfully.
  const good = rpc(head, honest);
  const w = new PositionWallet({
    chainId: 8453n,
    pool: POOL,
    deploymentBlock: START,
    positions: [],
    rpc: good.provider,
    words: WORDS,
    helpers: h,
    prove: nodeProve(h),
    history: new PoolHistory({
      chainId: 8453,
      pool: POOL,
      deploymentBlock: START,
      provider: good.provider,
      store,
    }),
    save: async () => {},
  });
  const tree = new h.PoolTree();
  tree.append(honest);
  const root = { root: tree.membership(3, [1]).root, leaves: 3 };
  const membership = (view: PoolView) =>
    (
      w as unknown as {
        membership(
          view: PoolView,
          root: { root: string; leaves: number },
          indices: number[],
        ): Promise<Membership>;
      }
    ).membership(view, root, [1]);
  head.number += 75;
  const stale = await w.history.sync();
  expect(stale.leaves[0]).toBe(altered[0]);
  await expect(membership(stale)).rejects.toThrow("does not match its logs");
  head.number += 75;
  good.getLogs.mockClear();
  const view = await w.history.sync();
  expect(good.getLogs.mock.calls[0][0].fromBlock).toBe(START);
  expect(view.leaves).toEqual(honest);
  await membership(view);
});
