// The wallets live on Sepolia keep their stored pool history and account state across this build.
// The fixture was written by main's own `PositionWallet` and `PoolHistory` (21e146915) over a
// synthetic pool: its chain, its memos, and what main stored and found at two heads. This build
// must read what main stored, continue from it, and find exactly what main found. Only its saved
// memo position may stay further back: this build saves none past a log that isn't final.
import { readFileSync } from "node:fs";
import { Log, ZeroHash, type Provider } from "ethers";
import { describe, expect, it } from "vitest";
import { loadNodeProver } from "./testProver.js";
import {
  KEPT_DEPTH,
  memoryHistoryStore,
  type PoolHistorySnapshot,
  type PoolView,
} from "./history.js";
import { memoryMemoStore } from "./relay.js";
import {
  PositionWallet,
  emptyPositionWalletState,
  type PositionWalletState,
} from "./wallet.js";

interface Found {
  head: number;
  leaves: number;
  logs: number;
  notes: unknown[];
  balance: string;
  state: PositionWalletState;
  snapshot: PoolHistorySnapshot;
}
const fixture = JSON.parse(
  readFileSync(
    new URL("../../test/fixtures/stark-sync-main.json", import.meta.url),
    "utf8",
  ),
) as {
  words: string;
  chainId: string;
  pool: string;
  position: {
    id: string;
    token: string;
    mode: "idle";
    symbol: string;
    decimals: number;
  };
  chain: {
    number: number;
    hash: string;
    timestamp: number;
    logs: {
      topics: string[];
      data: string;
      transactionHash: string;
      index: number;
    }[];
  }[];
  memos: string[];
  first: Found;
  second: Found;
};
const h = await loadNodeProver();
const CHAIN = BigInt(fixture.chainId);

/** The fixture's chain, up to `head`. */
function chainTo(head: number): Provider {
  const provider = {} as Provider;
  const blocks = fixture.chain.filter((b) => b.number <= head);
  const logs = blocks.map((b) =>
    b.logs.map(
      (l) =>
        new Log(
          {
            ...l,
            address: fixture.pool,
            blockNumber: b.number,
            blockHash: ZeroHash,
            transactionIndex: 0,
            removed: false,
          },
          provider,
        ),
    ),
  );
  Object.assign(provider, {
    getBlock: async (tag: number | string) => {
      const b =
        tag === "latest"
          ? blocks.at(-1)
          : blocks[Number(tag) - blocks[0].number];
      return b
        ? { number: b.number, hash: b.hash, timestamp: b.timestamp }
        : null;
    },
    getLogs: async ({
      fromBlock,
      toBlock,
    }: {
      fromBlock: number;
      toBlock: number;
    }) =>
      logs
        .slice(
          Math.max(0, fromBlock - blocks[0].number),
          toBlock - blocks[0].number + 1,
        )
        .flat(),
  });
  return provider;
}

async function walletAt(
  head: number,
  state: PositionWalletState,
  snapshot?: PoolHistorySnapshot,
) {
  const memos = memoryMemoStore();
  for (const memo of fixture.memos) await memos.put(memo);
  const historyStore = memoryHistoryStore();
  if (snapshot) await historyStore.replace(structuredClone(snapshot));
  const wallet = new PositionWallet({
    chainId: CHAIN,
    pool: fixture.pool,
    deploymentBlock: 1,
    positions: [fixture.position],
    rpc: chainTo(head),
    words: fixture.words,
    helpers: h,
    prove: (() => {
      throw new Error("no proofs here");
    }) as never,
    state,
    save: async () => {},
    historyStore,
    memos,
  });
  const view = await wallet.sync();
  return {
    view,
    found: {
      head: view.head.number,
      leaves: view.leafCount,
      logs: view.logCount,
      notes: wallet.notes(view).map((n) => ({
        index: n.index,
        cm: n.cm,
        nf: n.nf,
        position: n.position,
        shares: n.shares.toString(),
        spent: n.spent,
        kind: n.kind,
        source: n.source,
      })),
      balance: wallet
        .spendable(view, fixture.position.id)
        .reduce((s, n) => s + n.shares, 0n)
        .toString(),
      state: JSON.parse(JSON.stringify(wallet.state)),
      snapshot: await historyStore.load(),
    },
  };
}

/**
 * What main found, with the memo position this build saves: no further than the logs a
 * reorganisation can still replace, `KEPT_DEPTH` deep as the fixture's RPC names no finalized block.
 */
function settled(found: Found, view: PoolView): Found {
  let final = 0;
  while (
    final < view.logCount &&
    view.log(final).block <= view.head.number - KEPT_DEPTH
  )
    final++;
  return {
    ...found,
    state: {
      ...found.state,
      memosScanned: Math.min(found.state.memosScanned, final),
    },
  };
}

describe("history and accounts written by main", () => {
  it("are what main wrote: notes, spends and payments found", () => {
    // The fixture exercises what the comparison is about.
    const { first, second } = fixture;
    expect(second.notes.length).toBeGreaterThan(first.notes.length);
    expect(second.notes.some((n) => (n as { spent: boolean }).spent)).toBe(
      true,
    );
    expect(second.state.notes.length).toBeGreaterThan(0);
    expect(first.snapshot.through).toBeLessThan(first.head);
    expect(second.state.memosScanned).toBeGreaterThan(first.state.memosScanned);
  });

  it("read at the head main wrote them, find what main found", async () => {
    const { first } = fixture;
    const { found, view } = await walletAt(
      first.head,
      structuredClone(first.state),
      first.snapshot,
    );
    expect(found).toEqual(settled(first, view));
  });

  it("continue to a later head exactly as main did", async () => {
    const { first, second } = fixture;
    const { found, view } = await walletAt(
      second.head,
      structuredClone(first.state),
      first.snapshot,
    );
    expect(found).toEqual(settled(second, view));
  });

  it("match a cold sync of this build", async () => {
    const { second } = fixture;
    const { found, view } = await walletAt(
      second.head,
      emptyPositionWalletState(CHAIN, fixture.pool),
    );
    expect(found).toEqual(settled(second, view));
  });
});
