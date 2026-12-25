// A proof names the newest committed root when it holds the notes, else the pool's current root,
// which its own transaction commits inline. A leaf landing first leaves that root behind: the
// relayer's simulation refuses it (`UnknownRoot`) and the wallet proves again. A refund needs an
// old committed root; an order filled later commits one first.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JsonRpcProvider, toBeHex } from "ethers";
import { SEAL_POOL } from "./abi.js";
import { loadNodeProver, treeRoot } from "./testProver.js";
import { PoolView, type PoolEvent } from "./history.js";
import { RelayerError, type PositionActionRelay } from "./relay.js";
import { InsufficientSharesError } from "./planner.js";
import {
  COMMIT_WAIT_SECONDS,
  PositionWallet,
  RefundNotReadyError,
  RelayFeeRoseError,
  emptyPositionWalletState,
  staleRoot,
  type HeldNote,
} from "./wallet.js";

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
const hex = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;

/** The pool with `leaves` deposits and roots committed over each of `roots` leaves. */
const pool = (leaves: number, ...roots: number[]) =>
  new PoolView({ number: 7, hash: "0x07", timestamp: 1_000 }, [
    ...Array.from(
      { length: leaves },
      (_, i): PoolEvent => ({
        event: "Deposit",
        positionId: USDC.id,
        cm: hex(0x1000 + i),
        leaf: i,
        amount: "1",
        shares: "1",
        hint: hex(0),
        block: 1,
        index: i,
        tx: "0x",
      }),
    ),
    ...roots.map(
      (n, i): PoolEvent => ({
        event: "RootCommitted",
        root: hex(i + 1),
        leaves: n,
        block: 2,
        index: i,
        tx: "0x",
      }),
    ),
  ]);
/** The pool's root over its first `leaves` deposits: the tree a proof's witness names. */
const roots = new Map<number, string>();
const currentOf = (leaves: number) => {
  let root = roots.get(leaves);
  if (!root) {
    root = treeRoot(
      h,
      Array.from({ length: leaves }, (_, i) => hex(0x1000 + i)),
    );
    roots.set(leaves, root);
  }
  return root;
};

/** A wallet whose syncs read `views` in turn, over a pool contract that answers from them. */
function wallet(
  views: PoolView[],
  prove = vi.fn(),
  options: { signal?: AbortSignal; pollMilliseconds?: number } = {},
) {
  const w = new PositionWallet({
    chainId: CHAIN,
    pool: POOL,
    deploymentBlock: 0,
    positions: [USDC as never],
    rpc: new JsonRpcProvider("http://127.0.0.1:1"),
    words: WORDS,
    helpers: h as never,
    prove: prove as never,
    proofsVerifiedByProver: true,
    state: emptyPositionWalletState(CHAIN, POOL),
    save: async () => {},
    signal: () => options.signal,
    pollMilliseconds: options.pollMilliseconds ?? 1,
  });
  let syncs = 0;
  let last = views[0];
  w.sync = async () => (last = views[Math.min(syncs++, views.length - 1)]);
  const rootTimes = new Map<string, bigint>();
  (w as unknown as { pool: unknown }).pool = {
    currentRoot: async () => currentOf(last.leaves.length),
    nextIndex: async () => BigInt(last.leaves.length),
    rootTime: async (root: string) => rootTimes.get(root) ?? 0n,
  };
  const internals = w as unknown as {
    rootNow(
      view: PoolView,
      index: number,
    ): Promise<{ root: string; leaves: number; fresh: boolean }>;
    refundRoot(view: PoolView, index: number): Promise<{ root: string }>;
    rootCommitted(
      view: PoolView,
      index: number,
      commit?: () => Promise<unknown>,
    ): Promise<{ root: { leaves: number } }>;
    spendable(): HeldNote[];
    landed(): Promise<PoolView>;
    last: PoolView;
  };
  return { w, internals, rootTimes, syncs: () => syncs };
}

const note = (index: number, shares: bigint) =>
  ({
    index,
    shares,
    position: USDC.id,
    nf: hex(0xf000 + index),
    cm: hex(0x1000 + index),
    file: {},
    spent: false,
    kind: "note",
    source: "words",
  }) as unknown as HeldNote;

describe("the root a proof names", () => {
  it("names the newest committed root when it holds the notes: no commit to pay", async () => {
    const { internals } = wallet([pool(62, 59, 62)]);
    await expect(internals.rootNow(pool(62, 59, 62), 40)).resolves.toEqual({
      root: hex(2),
      leaves: 62,
      block: 2,
      fresh: false,
    });
  });

  it("names the pool's current, uncommitted root for newer notes", async () => {
    const view = pool(64, 59);
    const { internals } = wallet([view]);
    await expect(internals.rootNow(view, 61)).resolves.toEqual({
      root: currentOf(64),
      leaves: 64,
      fresh: true,
    });
  });

  it("refuses a current root if the chain and the synced logs disagree", async () => {
    const { internals } = wallet([pool(65, 59)]);
    await expect(internals.rootNow(pool(64, 59), 61)).rejects.toThrow(
      "does not match its logs",
    );
  });

  it("proves against the current root and again when a leaf landed first", async () => {
    const first = pool(64, 59);
    // A deposit lands before the relayer simulates: the proof's root is left behind.
    const later = pool(65, 59);
    const prove = vi.fn(
      async (_kind: string, witness: { root: string; paths: string[][] }) => {
        expect(witness.paths).toHaveLength(1);
        const count = witness.root === currentOf(65) ? 65 : 64;
        return {
          result: {
            root: currentOf(count),
            nf: [hex(0xf000 + 61), hex(0xe000)],
            cm: [hex(0xa000 + count), hex(0xa100), hex(0xa200)],
            expiry: "2000",
            calldata: "0x",
          },
          ms: 1,
        };
      },
    );
    const { w, internals } = wallet([first, first, later, later], prove);
    internals.spendable = () => [note(61, 100n)];
    internals.landed = async () => later;
    const submit = vi
      .fn()
      .mockRejectedValueOnce(
        new RelayerError(422, "simulation_failed", "UnknownRoot"),
      )
      .mockResolvedValue({ transactionHash: hex(0xabc) });
    const relay: PositionActionRelay = {
      executor: "0x00000000000000000000000000000000000000b2",
      deadline: 2000n,
      feePosition: USDC.id,
      fee: { precommitment: hex(9), shares: 3n },
      newRoot: true,
      submit,
    };
    const out = await w.split(undefined, USDC.id, 50n, relay);
    expect(out.transactionHash).toBe(hex(0xabc));
    expect(prove).toHaveBeenCalledTimes(2);
    expect(submit).toHaveBeenCalledTimes(2);
    expect(out.root).toEqual({ root: currentOf(65), leaves: 65, fresh: true });
    // The refused proof can still land, so its record stays. Both hold the same note once.
    expect(w.inFlight()).toHaveLength(2);
  });

  /** A split of 50 over a note no committed root holds, its quote asked again at `again` shares. */
  const requoted = (again: bigint) => {
    const view = pool(64, 59);
    const prove = vi.fn(async () => ({
      result: {
        root: currentOf(64),
        nf: [hex(0xf000 + 61), hex(0xe000)],
        cm: [hex(0xa000), hex(0xa100), hex(0xa200)],
        expiry: "2000",
        calldata: "0x",
      },
      ms: 1,
    }));
    const { w, internals } = wallet([view], prove);
    internals.spendable = () => [note(61, 100n)];
    internals.landed = async () => view;
    const submit = vi.fn(async () => ({ transactionHash: hex(1) }));
    const priced: PositionActionRelay = {
      executor: "0x00000000000000000000000000000000000000b2",
      deadline: 2000n,
      feePosition: USDC.id,
      fee: { precommitment: hex(9), shares: again },
      newRoot: true,
      submit,
    };
    const requote = vi.fn(async () => priced);
    const reviewed: PositionActionRelay = {
      ...priced,
      fee: { precommitment: hex(9), shares: 3n },
      newRoot: false,
      requote,
    };
    return { w, prove, submit, requote, reviewed };
  };

  it("asks the relayer again with the inline commit priced in when the notes are new", async () => {
    const { w, prove, requote, reviewed } = requoted(8n);
    // The caller allowed up to 8 shares for this action.
    await w.split(undefined, USDC.id, 50n, { ...reviewed, maxFee: 8n });
    expect(requote).toHaveBeenCalledWith(true);
    expect((prove.mock.calls as unknown[][])[0][1]).toMatchObject({
      feeShares: "8",
    });
  });

  it("never proves with a fee above the reviewed one when it asks again", async () => {
    const { w, prove, submit, requote, reviewed } = requoted(8n);
    const refused = w.split(undefined, USDC.id, 50n, reviewed);
    await expect(refused).rejects.toBeInstanceOf(RelayFeeRoseError);
    await expect(refused).rejects.toMatchObject({ allowed: 3n, quoted: 8n });
    expect(requote).toHaveBeenCalledWith(true);
    expect(prove).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it("proves with a quote asked again that charges no more than the reviewed one", async () => {
    const { w, prove, reviewed } = requoted(3n);
    await w.split(undefined, USDC.id, 50n, reviewed);
    expect((prove.mock.calls as unknown[][])[0][1]).toMatchObject({
      feeShares: "3",
    });
  });

  it("tells a stale root from other refusals", () => {
    expect(
      staleRoot(new RelayerError(422, "simulation_failed", "UnknownRoot")),
    ).toBe(true);
    expect(
      staleRoot(new RelayerError(422, "simulation_failed", "AlreadySpent")),
    ).toBe(false);
    // A signer's estimate carries the decoded revert.
    expect(staleRoot({ revert: { name: "UnknownRoot" } })).toBe(true);
    expect(staleRoot(new Error("insufficient funds"))).toBe(false);
  });

  it("recognizes UnknownRoot in a wrapped RPC error or a wallet's short message", () => {
    const data = SEAL_POOL.encodeErrorResult("UnknownRoot");
    expect(staleRoot({ info: { error: { data } } })).toBe(true);
    expect(staleRoot({ shortMessage: `execution reverted: ${data}` })).toBe(
      true,
    );
    const unrelated = { info: {} };
    unrelated.info = { error: unrelated };
    expect(staleRoot(unrelated)).toBe(false);
  });
});

describe("refunds and orders", () => {
  it("a refund names the oldest committed root once it is seven days old", async () => {
    const view = pool(64, 59, 62);
    const { internals, rootTimes } = wallet([view]);
    rootTimes.set(hex(2), 100n);
    // 62 holds note 60; committed at 100, so open from 100 + 7 days.
    await expect(internals.refundRoot(view, 60)).rejects.toMatchObject({
      availableAt: 100n + 604_800n,
      started: true,
    });
    const late = new PoolView(
      { number: 7, hash: "0x07", timestamp: 700_000 },
      view.logs,
    );
    await expect(internals.refundRoot(late, 60)).resolves.toMatchObject({
      root: hex(2),
    });
  });

  it("a refund whose note no committed root holds has not started its seven days", async () => {
    const view = pool(64, 59);
    const { internals } = wallet([view]);
    const failure = await internals
      .refundRoot(view, 61)
      .catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(RefundNotReadyError);
    expect(failure).toMatchObject({ started: false });
  });

  it("an order filled later commits a root first, once, and waits for it", async () => {
    const { internals } = wallet([pool(64, 59), pool(64, 59, 64)]);
    const commit = vi.fn(async () => undefined);
    const { root } = await internals.rootCommitted(pool(64, 59), 61, commit);
    expect(root.leaves).toBe(64);
    expect(commit).toHaveBeenCalledTimes(1);
    const none = vi.fn();
    await internals.rootCommitted(pool(64, 59, 64), 61, none);
    expect(none).not.toHaveBeenCalled();
  });
});

describe("picking notes", () => {
  const pick = (view: PoolView, notes: HeldNote[], shares: bigint) =>
    (
      wallet([pool(0)]).w as unknown as {
        pick(
          view: PoolView,
          position: string,
          notes: HeldNote[],
          shares: bigint,
        ): HeldNote[];
      }
    ).pick(view, USDC.id, notes, shares);

  it("too few free shares name the position, for the app to say it in the token", () => {
    const failure = (() => {
      try {
        pick(pool(0, 59), [note(12, 30n)], 31n);
      } catch (error) {
        return error;
      }
    })();
    expect(failure).toBeInstanceOf(InsufficientSharesError);
    expect(failure).toMatchObject({
      available: 30n,
      wanted: 31n,
      position: toBeHex(BigInt(USDC.id), 32),
    });
  });

  it("prefers notes a committed root holds when they are enough", () => {
    // 61 is the fresh change of a payment, not committed yet; 12 and 40 are.
    const notes = [note(61, 70n), note(40, 50n), note(12, 30n)];
    expect(pick(pool(0, 59), notes, 25n).map((n) => n.index)).toEqual([12]);
    expect(pick(pool(0, 59), notes, 60n).map((n) => n.index)).toEqual([40, 12]);
    expect(pick(pool(0, 59), notes, 90n).map((n) => n.index)).toEqual([61, 40]);
  });

  it("says when a spend commits the current root inline", () => {
    const { w, internals } = wallet([pool(0)]);
    internals.spendable = () => [note(61, 70n), note(40, 50n), note(12, 30n)];
    internals.last = pool(0, 59);
    expect(w.commitsRoot(USDC.id, 60n)).toBe(false);
    expect(w.commitsRoot(USDC.id, 90n)).toBe(true);
    internals.last = pool(0, 59, 62);
    expect(w.commitsRoot(USDC.id, 90n)).toBe(false);
    // Only a consolidation first holds it: its note is new.
    expect(w.commitsRoot(USDC.id, 140n)).toBe(true);
  });
});

describe("waiting for the root of a deferred order", () => {
  const view = pool(64, 59);
  const ready = pool(64, 59, 64);
  const limit = COMMIT_WAIT_SECONDS * 1000;

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("needs a commit callback before it can wait on newer notes", async () => {
    const { internals, syncs } = wallet([view]);
    await expect(internals.rootCommitted(view, 61)).rejects.toThrow(
      "rootCommit",
    );
    expect(syncs()).toBe(0);
  });

  it("stops at the deadline even if the pool read never responds", async () => {
    const { w, internals } = wallet([view]);
    const sync = vi
      .spyOn(w, "sync")
      .mockReturnValue(new Promise<PoolView>(() => {}));
    const commit = vi.fn(async () => {});
    const failed = vi.fn();
    void internals.rootCommitted(view, 61, commit).catch(failed);
    await vi.advanceTimersByTimeAsync(limit - 1);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(failed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(failed).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: expect.stringContaining("weren't ready"),
      }),
    );
    expect(commit).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("caps a long polling interval and preserves the last RPC failure", async () => {
    const { w, internals } = wallet([view], vi.fn(), {
      pollMilliseconds: limit * 2,
    });
    const unavailable = new Error("block still unavailable");
    const sync = vi.spyOn(w, "sync").mockRejectedValue(unavailable);
    const failed = vi.fn();
    void internals.rootCommitted(view, 61, async () => {}).catch(failed);
    await vi.advanceTimersByTimeAsync(limit);
    expect(failed).toHaveBeenCalledExactlyOnceWith(unavailable);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("refuses a late result even if a suspended page has not run its timers", async () => {
    const { w, internals } = wallet([ready]);
    vi.spyOn(w, "sync").mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + limit);
      return ready;
    });
    await expect(
      internals.rootCommitted(view, 61, async () => {}),
    ).rejects.toThrow("weren't ready");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("starts the wait after the user finishes confirming the commit", async () => {
    const { internals } = wallet([ready]);
    const commit = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, limit + 1000));
    });
    const result = internals.rootCommitted(view, 61, commit);
    await vi.advanceTimersByTimeAsync(limit + 1000);
    await expect(result).resolves.toMatchObject({ root: { leaves: 64 } });
    expect(commit).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("recovers after a failed poll without sending another commit", async () => {
    const { w, internals } = wallet([ready]);
    const sync = vi
      .spyOn(w, "sync")
      .mockRejectedValueOnce(new Error("temporarily unavailable"));
    const commit = vi.fn(async () => {});
    const result = internals.rootCommitted(view, 61, commit);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toMatchObject({ root: { leaves: 64 } });
    expect(sync).toHaveBeenCalledTimes(2);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not ask for a transaction after a cancellation", async () => {
    const stop = new AbortController();
    const { internals, syncs } = wallet([ready], vi.fn(), {
      signal: stop.signal,
    });
    const commit = vi.fn();
    stop.abort(new Error("order cancelled"));
    await expect(internals.rootCommitted(view, 61, commit)).rejects.toBe(
      stop.signal.reason,
    );
    expect(commit).not.toHaveBeenCalled();
    expect(syncs()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("observes a rejected commit even if the callback cancels the order", async () => {
    const stop = new AbortController();
    const { internals, syncs } = wallet([ready], vi.fn(), {
      signal: stop.signal,
    });
    const commit = async () => {
      stop.abort(new Error("order cancelled"));
      throw new Error("commit failed");
    };
    await expect(internals.rootCommitted(view, 61, commit)).rejects.toBe(
      stop.signal.reason,
    );
    expect(syncs()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears a transient RPC failure when a later read succeeds without the root", async () => {
    const { w, internals } = wallet([view], vi.fn(), {
      pollMilliseconds: limit / 2,
    });
    const sync = vi
      .spyOn(w, "sync")
      .mockRejectedValueOnce(new Error("temporary error"));
    const result = expect(
      internals.rootCommitted(view, 61, async () => {}),
    ).rejects.toThrow("weren't ready");
    await vi.advanceTimersByTimeAsync(limit);
    await result;
    expect(sync).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves the cancellation reason during a poll and clears the next timer", async () => {
    const stop = new AbortController();
    const { internals, syncs } = wallet([view, ready], vi.fn(), {
      signal: stop.signal,
    });
    const commit = vi.fn(async () => {});
    const result = internals.rootCommitted(view, 61, commit);
    await vi.advanceTimersByTimeAsync(0);
    expect(syncs()).toBe(1);
    stop.abort(new Error("left the order"));
    await expect(result).rejects.toBe(stop.signal.reason);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(limit);
    expect(syncs()).toBe(1);
    expect(commit).toHaveBeenCalledTimes(1);
  });
});
