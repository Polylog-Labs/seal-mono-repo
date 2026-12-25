/**
 * Two reclaimable payments with one commitment (a payer's own client chooses `rho`): the pool holds
 * two notes, at two leaves with two nullifiers, and the app lists both. Each is collected by the
 * row the person chose, so the second can't be left for its payer to take back after seven days
 * (docs/hash-based/OPEN_QUESTIONS.md Q10).
 */
import { expect, it, vi } from "vitest";
import { JsonRpcProvider, toBeHex } from "ethers";
import {
  PoolView,
  PositionWallet,
  emptyPositionWalletState,
  memoHash,
  sealNoteMemo,
  wordKeys,
  type PoolEvent,
  type PositionActionRelay,
  type TransactResult,
  type TransactWitness,
} from "@seal-pool/sdk/stark";
import {
  loadNodeProver,
  treeRoot,
} from "../../../seal-pool/packages/sdk/src/stark/testProver";
import { SealAccountWallet } from "./seal-account";

const h = await loadNodeProver();
const ME = "abandon ".repeat(23) + "art";
const PAYER = "zoo ".repeat(23) + "vote";
const POOL = "0x00000000000000000000000000000000000000a1";
const hex = (n: number) => toBeHex(n, 32);
const USDC = {
  id: hex(0x11),
  token: toBeHex(0x11, 20),
  mode: "idle",
  symbol: "USDC",
  decimals: 6,
} as const;
const VALUE = 5_000_000_000n; // 5,000 USDC
const DAY = 86_400;

/** A payment of VALUE to ME that PAYER can take back, with `rho` chosen by PAYER. */
function payment(chain: bigint) {
  const opening = {
    recipientPk: h.accountPk(ME),
    refundPk: h.accountPk(PAYER),
    rho: [7, 6, 5, 4, 3, 2, 1],
  };
  const pre = h.pendPre(opening.recipientPk, opening.refundPk, opening.rho);
  const cm = h.noteCommitment(USDC.id, VALUE.toString(), pre).toLowerCase();
  const memo = () =>
    sealNoteMemo(wordKeys(ME).viewing.publicKey, chain, POOL, {
      position: USDC.id,
      shares: VALUE,
      precommitment: pre,
      pending: { refundPk: opening.refundPk, rho: opening.rho },
    });
  return { cm, memo };
}

/** ME's wallet over `logs`: each relayed claim lands at once, and `spent` names the leaves. */
function open(
  chain: bigint,
  logs: PoolEvent[],
  memos: Map<string, string>,
  time: number,
) {
  const clock = { time };
  const rpc = new JsonRpcProvider("http://127.0.0.1:1");
  rpc.destroy();
  const sdk = new PositionWallet({
    chainId: chain,
    pool: POOL,
    deploymentBlock: 0,
    positions: [USDC],
    rpc,
    words: ME,
    helpers: h,
    prove: (() => {
      throw new Error("unused");
    }) as never,
    state: emptyPositionWalletState(chain, POOL),
    pollMilliseconds: 1,
    save: async () => {},
    memos: {
      get: async (hash: string) => memos.get(hash.toLowerCase()),
      put: async () => {},
    } as never,
  });
  vi.spyOn(sdk.history, "sync").mockImplementation(
    async () =>
      new PoolView(
        { number: clock.time, hash: hex(clock.time), timestamp: clock.time },
        [...logs],
      ),
  );
  const spent: number[] = [];
  let made = 0;
  Object.assign(sdk, {
    proveTransact: async (witness: TransactWitness & { root: string }) => {
      const note = sdk
        .notes(await sdk.sync())
        .find((n) => n.index === witness.inIndex[0])!;
      spent.push(note.index);
      const fresh = () => hex(0x700 + made++);
      return {
        result: {
          method: "transact",
          root: witness.root,
          nf: [note.nf, fresh()],
          cm: [fresh(), fresh(), fresh()],
          expiry: witness.expiry,
          calldata: "0x",
          hint: hex(0),
        } as unknown as TransactResult,
        ms: 1,
      };
    },
  });
  const leaves = () =>
    logs.reduce(
      (n, log) => (log.event === "Transact" ? n + log.cm.length : n),
      0,
    );
  const relay = (): PositionActionRelay => ({
    executor: toBeHex(0xb2, 20),
    deadline: BigInt(clock.time + 600),
    feePosition: USDC.id,
    submit: async (_operation, proof) => {
      const p = proof as TransactResult;
      logs.push({
        event: "Transact",
        nf: p.nf,
        cm: p.cm,
        firstIndex: leaves(),
        memoHash: hex(0),
        hint: hex(0),
        index: logs.length,
        block: 2,
        tx: hex(0x600 + logs.length),
      } as PoolEvent);
      clock.time += 12;
      return { transactionHash: hex(0x600) };
    },
  });
  return { wallet: new SealAccountWallet(sdk, rpc), spent, relay, clock };
}

it.each([1n, 8453n])(
  "chain %s: both payments of one commitment are collected, each by its own row",
  async (chain) => {
    const { cm, memo } = payment(chain);
    const memos = new Map<string, string>();
    const [m1, m2] = [memo(), memo()];
    for (const m of [m1, m2]) memos.set(memoHash(m).toLowerCase(), m);
    const leaves = [cm, hex(0x21), hex(0x22), cm, hex(0x23), hex(0x24)];
    const logs: PoolEvent[] = [
      {
        event: "PositionRegistered",
        positionId: USDC.id,
        token: USDC.token,
        mode: 0,
        index: 0,
        block: 1,
        tx: hex(1),
      },
      {
        event: "Transact",
        nf: [hex(0x31), hex(0x32)],
        cm: leaves.slice(0, 3) as never,
        firstIndex: 0,
        memoHash: memoHash(m1),
        hint: hex(0),
        index: 1,
        block: 1,
        tx: hex(2),
      },
      {
        event: "Transact",
        nf: [hex(0x33), hex(0x34)],
        cm: leaves.slice(3) as never,
        firstIndex: 3,
        memoHash: memoHash(m2),
        hint: hex(0),
        index: 2,
        block: 1,
        tx: hex(3),
      },
      {
        event: "RootCommitted",
        root: treeRoot(h, leaves),
        leaves: 6,
        index: 3,
        block: 1,
        tx: hex(4),
      },
    ];
    const { wallet, spent, relay, clock } = open(chain, logs, memos, 1_000);
    await wallet.sync();
    expect(wallet.claimable.map((n) => [n.index, n.note.value])).toEqual([
      [0, VALUE],
      [3, VALUE],
    ]);
    expect(new Set(wallet.claimable.map((n) => n.nf)).size).toBe(2);

    // The second row first: its own note, though the commitment's first leaf is unspent.
    const second = wallet.claimable[1];
    await wallet.claim(undefined, second.proof.leaf, relay(), second.nf);
    expect(spent).toEqual([3]);
    expect(wallet.claimable.map((n) => n.index)).toEqual([0]);
    // By its commitment alone: the note of that commitment still unspent.
    await wallet.claim(undefined, wallet.claimable[0].proof.leaf, relay());
    expect(spent).toEqual([3, 0]);
    expect(wallet.claimable).toEqual([]);
    clock.time += 8 * DAY;
    await wallet.sync();
    expect(wallet.claimable).toEqual([]);
  },
);

// Q10: the payer makes leaf 0 for itself, tells nobody, takes it back after seven days, then pays
// the same commitment at leaf 3 with an honest memo.
it.each([1n, 8453n])(
  "chain %s: a payment whose commitment's first leaf its payer took back is collected",
  async (chain) => {
    const { cm, memo } = payment(chain);
    const m = memo();
    const memos = new Map([[memoHash(m).toLowerCase(), m]]);
    const leaves = [cm, hex(0x21), hex(0x22), cm, hex(0x23), hex(0x24)];
    const logs: PoolEvent[] = [
      {
        event: "PositionRegistered",
        positionId: USDC.id,
        token: USDC.token,
        mode: 0,
        index: 0,
        block: 1,
        tx: hex(1),
      },
      {
        event: "Transact",
        nf: [hex(0x31), hex(0x32)],
        cm: leaves.slice(0, 3) as never,
        firstIndex: 0,
        memoHash: hex(0x99),
        hint: hex(0),
        index: 1,
        block: 1,
        tx: hex(2),
      },
      {
        event: "RootCommitted",
        root: treeRoot(h, leaves.slice(0, 3)),
        leaves: 3,
        index: 2,
        block: 1,
        tx: hex(3),
      },
      {
        event: "Transact",
        nf: [hex(0x33), hex(0x34)],
        cm: leaves.slice(3) as never,
        firstIndex: 3,
        memoHash: memoHash(m),
        hint: hex(0),
        index: 3,
        block: 2,
        tx: hex(4),
      },
      {
        event: "RootCommitted",
        root: treeRoot(h, leaves),
        leaves: 6,
        index: 4,
        block: 2,
        tx: hex(5),
      },
    ];
    const { wallet, spent, relay } = open(chain, logs, memos, 1_000 + 8 * DAY);
    await wallet.sync();
    const old = wallet.sdk.notes(wallet.view!).find((n) => n.index === 0)!;
    // The payer's refund of leaf 0.
    logs.push({
      event: "Transact",
      nf: [old.nf, hex(0x35)],
      cm: [hex(0x25), hex(0x26), hex(0x27)],
      firstIndex: 6,
      memoHash: hex(0x98),
      hint: hex(0),
      index: 5,
      block: 2,
      tx: hex(6),
    });
    await wallet.sync();
    expect(wallet.claimable.map((n) => [n.index, n.note.value])).toEqual([
      [3, VALUE],
    ]);
    await wallet.claim(undefined, wallet.claimable[0].proof.leaf, relay());
    expect(spent).toEqual([3]);
    expect(wallet.claimable).toEqual([]);
  },
);
