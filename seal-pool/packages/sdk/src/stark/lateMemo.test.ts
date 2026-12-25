/**
 * A payment whose memo reaches the recipient's relayer late. A relayer copies another relayer's
 * memos only once their event is final in its own history and a copy pass has run (Base's finalized
 * block lags its head by about 1,110 s, Ethereum's by two epochs). The recipient's app keeps looking
 * for a missing memo until its log is final and `MEMO_WAIT_SECONDS` old, and never saves its scan
 * position past a log a reorganisation can still replace.
 */
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { JsonRpcProvider, ZeroHash, toBeHex } from "ethers";
import { loadNodeProver } from "./testProver.js";
import { memoHash, randomBlind, sealNoteMemo } from "./memo.js";
import { decodeSealAddress } from "./address.js";
import {
  MEMO_WAIT_SECONDS,
  PositionWallet,
  emptyPositionWalletState,
} from "./wallet.js";
import { PoolView, type PoolEvent } from "./history.js";
import { memoryMemoStore, type MemoStore } from "./relay.js";
import { nodeProve } from "./types.js";

const h = await loadNodeProver();
const BOB =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";
const POOL = "0x00000000000000000000000000000000000000a1";
const USDC = {
  id: "0x0000000000000000000000000000000000000000000000000000000000000011",
  token: "0x0000000000000000000000000000000000000011",
  mode: "idle",
  symbol: "USDC",
  decimals: 6,
} as const;
const hex = (n: number) => toBeHex(n, 32);

/** A chain the test moves: its head, its block time and how far its finalized block lags. */
interface Chain {
  id: bigint;
  head: number;
  blockMs: number;
  lag: number;
}
const time = (chain: Chain, block: number) =>
  Math.floor((block * chain.blockMs) / 1000);

/** The recipient's wallet, over views that name the finalized block and block times as an RPC does. */
function recipient(chain: Chain, memos: MemoStore, logs: PoolEvent[]) {
  const rpc = new JsonRpcProvider("http://127.0.0.1:1");
  onTestFinished(() => rpc.destroy());
  const w = new PositionWallet({
    chainId: chain.id,
    pool: POOL,
    deploymentBlock: 0,
    positions: [USDC],
    rpc,
    words: BOB,
    helpers: h,
    prove: nodeProve(h),
    state: emptyPositionWalletState(chain.id, POOL),
    memos,
    save: async () => {},
  });
  const sync = vi.spyOn(w.history, "sync").mockImplementation(
    async () =>
      new PoolView(
        {
          number: chain.head,
          hash: hex(chain.head),
          timestamp: time(chain, chain.head),
          finalized: chain.head - chain.lag,
        },
        [...logs],
        undefined,
        async (block) => time(chain, block),
      ),
  );
  onTestFinished(() => sync.mockRestore());
  return w;
}

function payment(w: PositionWallet, chain: bigint, shares: bigint) {
  const to = decodeSealAddress(w.paymentAddress());
  const blind = randomBlind();
  const pre = h.precommitment(to.pk, blind);
  const cm = h.noteCommitment(USDC.id, shares.toString(), pre);
  const memo = sealNoteMemo(to.viewingKey, chain, POOL, {
    position: USDC.id,
    shares,
    precommitment: pre,
    blind,
  });
  return { cm, memo };
}

const registered: PoolEvent = {
  event: "PositionRegistered",
  positionId: USDC.id,
  token: USDC.token,
  mode: 0,
  index: 0,
  block: 1,
  tx: hex(1),
};
const transact = (
  d: { cm: string; memo: string },
  at: number,
  block: number,
  n: number,
): PoolEvent => ({
  event: "Transact",
  index: 0,
  block,
  tx: hex(100 + n),
  firstIndex: at * 3,
  cm: [d.cm, hex(10 + 2 * n), hex(11 + 2 * n)],
  nf: [hex(50 + 2 * n), hex(51 + 2 * n)],
  memoHash: memoHash(d.memo),
  hint: ZeroHash,
});

describe("a payment whose memo reaches the recipient's relayer late", () => {
  // Blocks per 15 s background sync, the finalized block's lag (measured on 2026-12-24: Base 5,550
  // blocks, Ethereum two epochs) and the age at which the recipient's relayer has its copy: after
  // finality and half a 300 s copy pass.
  it.each([
    {
      name: "Base, 0.2 s blocks",
      chain: { id: 8453n, head: 1_000, blockMs: 200, lag: 5_550 },
      perSync: 75,
      served: 5_550 + 750,
    },
    {
      name: "Ethereum, 12 s blocks",
      chain: { id: 1n, head: 1_000, blockMs: 12_000, lag: 64 },
      perSync: 1,
      served: 64 + 13,
    },
  ])(
    "$name: an app that stays open finds it once the relayer has it",
    async ({ chain, perSync, served }) => {
      const memos = memoryMemoStore();
      const get = vi.spyOn(memos, "get");
      const logs: PoolEvent[] = [registered];
      const w = recipient(chain, memos, logs);
      await w.sync();
      const d = payment(w, chain.id, 5_000_000_000n);
      const mined = chain.head + 1;
      logs.push(transact(d, 0, mined, 0));
      let syncs = 0;
      while (chain.head + perSync - mined < served) {
        chain.head += perSync;
        await w.sync();
        syncs++;
      }
      expect((await w.balances()).map((b) => b.shares)).toEqual([0n]);
      // Still looked for, less often as it stays missing: not at every sync.
      expect(w.state.memosScanned).toBe(1);
      expect(get.mock.calls.length).toBeGreaterThan(1);
      expect(get.mock.calls.length).toBeLessThan(Math.max(4, syncs / 4));
      await memos.put(d.memo);
      // Found within the longest wait between reads (300 s), however long it was missing.
      let after = 0;
      while ((await w.balances())[0].shares === 0n && after < 30) {
        chain.head += perSync;
        await w.sync();
        after++;
      }
      expect(after * perSync * chain.blockMs).toBeLessThanOrEqual(315_000);
      expect(await w.balances()).toEqual([
        { position: USDC, shares: 5_000_000_000n, notes: 1 },
      ]);
      // Final now: the scan position moves past it.
      expect(w.state.memosScanned).toBe(2);
    },
  );

  it("gives a missing memo up only once its log is final and six hours old", async () => {
    const chain = { id: 1n, head: 1_000, blockMs: 12_000, lag: 64 };
    const memos = memoryMemoStore();
    const logs: PoolEvent[] = [registered];
    const w = recipient(chain, memos, logs);
    await w.sync();
    const d = payment(w, chain.id, 9n);
    logs.push(transact(d, 0, 1_001, 0));
    const wait = (6 * 3600 * 1000) / chain.blockMs;
    // Every 15 minutes of chain time until just before the wait ends: still looked for.
    while (chain.head + 75 < 1_001 + wait) {
      chain.head += 75;
      await w.sync();
      expect(w.state.memosScanned).toBe(1);
    }
    chain.head = 1_001 + wait;
    await w.sync();
    expect(w.state.memosScanned).toBe(2);
    expect((await w.balances()).map((b) => b.shares)).toEqual([0n]);
    expect(MEMO_WAIT_SECONDS).toBe(6 * 3600);
  });

  it("a reorganisation while the app is closed doesn't hide a payment", async () => {
    // Every memo is in the store before its transaction, as for a payment the sender's wallet submits.
    const chain = { id: 1n, head: 1_000, blockMs: 12_000, lag: 64 };
    const memos = memoryMemoStore();
    const logs: PoolEvent[] = [registered];
    const w = recipient(chain, memos, logs);
    const x = payment(w, chain.id, 1_000_000n);
    const y = payment(w, chain.id, 9_000_000_000n);
    await memos.put(x.memo);
    await memos.put(y.memo);
    // Block 1000 holds X's payment. The app syncs, saves and is closed.
    logs.push(transact(x, 0, 1_000, 0));
    await w.sync();
    expect((await w.balances())[0].shares).toBe(1_000_000n);
    const saved = structuredClone(w.state);
    // Not final yet: the saved position stays before it.
    expect(saved.memosScanned).toBe(1);
    // Block 1000 is replaced: it now holds Y's payment, and X's follows in block 1001.
    logs.splice(1, 1, transact(y, 0, 1_000, 1), transact(x, 1, 1_001, 0));
    chain.head = 1_001;
    const reopened = recipient(chain, memos, logs);
    Object.assign(reopened.state, saved);
    await reopened.sync();
    expect((await reopened.balances())[0].shares).toBe(9_001_000_000n);
  });

  it("finds a memo served while its log is still in the live tail", async () => {
    const chain = { id: 8453n, head: 1_000, blockMs: 200, lag: 5_550 };
    const memos = memoryMemoStore();
    const logs: PoolEvent[] = [registered];
    const w = recipient(chain, memos, logs);
    await w.sync();
    const d = payment(w, chain.id, 7n);
    logs.push(transact(d, 0, 1_001, 0));
    chain.head = 1_020;
    await w.sync();
    expect((await w.balances()).map((b) => b.shares)).toEqual([0n]);
    await memos.put(d.memo);
    chain.head = 1_100;
    await w.sync();
    expect(await w.balances()).toEqual([
      { position: USDC, shares: 7n, notes: 1 },
    ]);
  });
});
