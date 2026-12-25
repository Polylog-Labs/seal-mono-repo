// A pending payment to an account's key arrives by its memo alone (role 5, SPEC §4.13): the
// memo carries the note's refund key and rho, so the receiver rebuilds `pendPre` with its own key
// and holds the payment to claim, with no payment file. A direct payment (role 6) carries the
// blind its sender drew, so it lands in the balance with nothing to claim.
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { JsonRpcProvider, ZeroHash, toBeHex } from "ethers";
import { loadNodeProver } from "./testProver.js";
import {
  type MemoNote,
  memoHash,
  randomBlind,
  sealNoteMemo,
  wordKeys,
} from "./memo.js";
import { decodeSealAddress } from "./address.js";
import {
  MEMO_WAIT_SECONDS,
  PositionWallet,
  emptyPositionWalletState,
} from "./wallet.js";
import { KEPT_DEPTH, PoolView, type PoolEvent } from "./history.js";
import { memoryMemoStore, httpMemoStore, type MemoStore } from "./relay.js";
import { nodeProve } from "./types.js";

const h = await loadNodeProver();
const BOB =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";
const ALICE =
  "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo vote";
const CHAIN = 11155111n;
const POOL = "0x00000000000000000000000000000000000000a1";
const USDC = {
  id: "0x0000000000000000000000000000000000000000000000000000000000000011",
  token: "0x0000000000000000000000000000000000000011",
  mode: "idle",
  symbol: "USDC",
  decimals: 6,
} as const;
const RHO = [11, 12, 13, 14, 15, 16, 17];
const hex = (n: number) => toBeHex(n, 32);

interface Delivery {
  memo: string;
  cm: string;
}

// Only the chain read is supplied by the test. The SDK reads and opens real
// envelopes, replays the three leaves per transfer and saves a wallet snapshot.
function bob(memos: MemoStore = memoryMemoStore()) {
  const state = emptyPositionWalletState(CHAIN, POOL);
  let height = 2;
  const rpc = new JsonRpcProvider("http://127.0.0.1:1");
  onTestFinished(() => rpc.destroy());
  const save = vi.fn(async (_snapshot: typeof state) => {});
  const w = new PositionWallet({
    chainId: CHAIN,
    pool: POOL,
    deploymentBlock: 0,
    positions: [USDC],
    rpc,
    words: BOB,
    helpers: h,
    prove: nodeProve(h),
    state,
    memos,
    save,
  });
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
  ];
  const history = vi
    .spyOn(w.history, "sync")
    .mockImplementation(
      async () =>
        new PoolView(
          { number: height, hash: hex(height), timestamp: height * 12 },
          [...logs],
          undefined,
          async (block) => block * 12,
        ),
    );
  onTestFinished(() => {
    history.mockRestore();
  });
  async function deliver(...payments: Delivery[]) {
    for (const { memo, cm } of payments) {
      await memos.put(memo);
      const i = logs.length - 1;
      logs.push({
        event: "Transact",
        index: i,
        block: 2,
        tx: hex(100 + i),
        firstIndex: i * 3,
        cm: [cm, hex(10 + 2 * i), hex(11 + 2 * i)],
        nf: [hex(50 + 2 * i), hex(51 + 2 * i)],
        memoHash: memoHash(memo),
        hint: ZeroHash,
      });
    }
    return w.sync();
  }
  return {
    w,
    state,
    deliver,
    save,
    logs,
    memos,
    mine: (count = 1) => {
      height += count;
    },
  };
}

/** Alice's transfer of 5 USDC to Bob's key: its memo, and the log that inserts its note. */
function transfer(
  bobPk: string,
  memoOf: (pre: string) => { pending?: { refundPk: string; rho: number[] } },
) {
  const alicePk = h.accountPk(ALICE);
  const pre = h.pendPre(bobPk, alicePk, RHO);
  const cm = h.noteCommitment(USDC.id, "5", pre);
  const memo = sealNoteMemo(wordKeys(BOB).viewing.publicKey, CHAIN, POOL, {
    position: USDC.id,
    shares: 5n,
    precommitment: pre,
    ...memoOf(pre),
  });
  return { alicePk, pre, cm, memo };
}

describe("a pending payment's memo", () => {
  it("makes the payment claimable with no payment file", async () => {
    const { w, state, deliver } = bob();
    const t = transfer(w.pk, () => ({
      pending: { refundPk: h.accountPk(ALICE), rho: RHO },
    }));
    const view = await deliver(t);
    expect(state.announced).toEqual([]);
    expect(state.notes).toEqual([
      {
        position: USDC.id,
        shares: "5",
        cm: t.cm.toLowerCase(),
        pending: { recipientPk: w.pk, refundPk: t.alicePk, rho: RHO },
        source: "received",
      },
    ]);
    expect(await w.payments()).toMatchObject([
      {
        direction: "incoming",
        commitment: t.cm,
        shares: 5n,
        status: "claimable",
      },
    ]);
    const [held] = w.notes(view);
    expect(held).toMatchObject({ kind: "claimable", shares: 5n, index: 0 });
    // Until it is claimed it is no input to anything: its sender, who holds its opening, would
    // see the action that spent it. Withdrawals, swaps, quotes and payments pick from `spendable`.
    expect(w.spendable(view, USDC.id)).toEqual([]);
    // The same memo read again adds nothing.
    await w.rebuild();
    expect(state.notes).toHaveLength(1);
  });

  it("tracks a sent payment from confirmation to refund eligibility and spending", async () => {
    const { w, state, logs, deliver, mine } = bob();
    const recipientPk = h.accountPk(ALICE);
    const pending = { recipientPk, refundPk: w.pk, rho: RHO };
    const pre = h.pendPre(recipientPk, w.pk, RHO);
    const cm = h.noteCommitment(USDC.id, "5", pre);
    const memo = sealNoteMemo(wordKeys(ALICE).viewing.publicKey, CHAIN, POOL, {
      position: USDC.id,
      shares: 5n,
      precommitment: pre,
      pending: { refundPk: w.pk, rho: RHO },
    });
    state.sent.push({
      kind: "pending",
      position: USDC.id,
      shares: "5",
      cm,
      pending,
      memo,
    });
    await expect(w.exportPayment(cm)).rejects.toThrow(/not been confirmed/);
    expect(await w.payments()).toEqual([]);

    const view = await deliver({ cm, memo });
    await expect(w.exportPayment(cm)).resolves.toMatchObject({
      commitment: cm,
      kind: "pending",
    });
    const [note] = w.notes(view);
    const rootTime = vi
      .spyOn(w.options.rpc, "call")
      .mockImplementation(async (request) => {
        expect(request.data).toBe(
          w.pool.interface.encodeFunctionData("rootTime", [hex(301)]),
        );
        return w.pool.interface.encodeFunctionResult("rootTime", [36n]);
      });
    const payment = {
      direction: "outgoing",
      status: "pending",
      commitment: cm,
    };
    expect(await w.payments()).toMatchObject([
      { ...payment, refundableAt: undefined },
    ]);
    expect(rootTime).not.toHaveBeenCalled();
    mine();
    logs.push({
      event: "RootCommitted",
      index: 0,
      block: 3,
      tx: hex(201),
      root: hex(301),
      leaves: 3,
    });
    expect(await w.payments()).toMatchObject([
      {
        ...payment,
        refundableAt: 36n + 7n * 24n * 3600n,
      },
    ]);
    expect(rootTime).toHaveBeenCalledTimes(1);

    mine();
    logs.push({
      event: "Transact",
      index: 0,
      block: 4,
      tx: hex(202),
      firstIndex: 3,
      cm: [hex(401), hex(402), hex(403)],
      nf: [note.nf, hex(404)],
      memoHash: ZeroHash,
      hint: ZeroHash,
    });
    expect(await w.payments()).toMatchObject([
      {
        ...payment,
        status: "spent",
        refundableAt: undefined,
      },
    ]);
    await expect(w.reclaim(undefined, cm)).rejects.toThrow(
      /already claimed or reclaimed/,
    );
    expect(rootTime).toHaveBeenCalledTimes(1);
  });

  it("checks a pending memo's position, precommitment and opening before saving the file", async () => {
    const { w, state, save } = bob();
    const { cm, pre, alicePk, memo } = transfer(w.pk, () => ({}));
    const file = {
      format: "seal-payment",
      stack: "hash-based",
      chainId: Number(CHAIN),
      pool: POOL,
      kind: "pending",
      position: USDC.id,
      shares: "5",
      commitment: cm,
      pending: { recipientPk: w.pk, refundPk: alicePk, rho: RHO },
    } as const;
    const view = wordKeys(BOB).viewing.publicKey;
    const fields = { position: USDC.id, shares: 5n, precommitment: pre };
    const opening = { refundPk: alicePk, rho: RHO };
    const sealed = (note: MemoNote) => sealNoteMemo(view, CHAIN, POOL, note);
    for (const other of [
      directPayment(w.paymentAddress(), 5n).memo,
      sealed({
        ...fields,
        position: toBeHex(BigInt(USDC.id) | (1n << 160n), 32),
      }),
      sealed({ ...fields, precommitment: w.pk }),
      sealed({ ...fields, shares: 6n }),
      sealed({ ...fields, blind: RHO }),
      sealed({ ...fields, pending: { ...opening, refundPk: w.pk } }),
      sealed({
        ...fields,
        pending: { ...opening, rho: RHO.slice().reverse() },
      }),
    ]) {
      await expect(w.importPayment({ ...file, memo: other })).rejects.toThrow(
        "memo does not open to this note",
      );
    }
    expect(save).not.toHaveBeenCalled();
    expect(state.notes).toEqual([]);
    // Older files only announced the note or omitted the memo.
    await w.importPayment({
      ...file,
      memo: sealed({ ...fields, pending: opening }),
    });
    await w.importPayment({ ...file, memo });
    await w.importPayment(file);
    expect(state.notes).toHaveLength(1);
    expect(state.notes[0].cm).toBe(cm);
  });

  it("takes over a payment an older memo only announced", async () => {
    const { w, state, deliver, logs, memos } = bob();
    const old = transfer(w.pk, () => ({}));
    await deliver(old);
    expect(state.announced.map((a) => a.cm)).toEqual([old.cm]);
    const now = transfer(w.pk, () => ({
      pending: { refundPk: h.accountPk(ALICE), rho: RHO },
    }));
    // Replay the same commitment with the newer memo format.
    await memos.put(now.memo);
    const last = logs.at(-1);
    if (last?.event !== "Transact") throw new Error("Missing payment log");
    last.memoHash = memoHash(now.memo);
    await w.rebuild();
    expect(state.announced).toEqual([]);
    expect(state.notes.map((n) => n.cm)).toEqual([now.cm.toLowerCase()]);
  });

  it("only announces a payment whose opening does not rebuild its precommitment", async () => {
    const { w, state, deliver } = bob();
    const t = transfer(w.pk, () => ({
      pending: { refundPk: h.accountPk(ALICE), rho: [1, 2, 3, 4, 5, 6, 7] },
    }));
    await deliver(t);
    expect(state.notes).toEqual([]);
    expect(state.announced.map((a) => a.cm)).toEqual([t.cm]);
  });

  it("is ignored when the log did not insert its note", async () => {
    const { w, state, deliver } = bob();
    const t = transfer(w.pk, () => ({
      pending: { refundPk: h.accountPk(ALICE), rho: RHO },
    }));
    await deliver({ ...t, cm: hex(88) });
    expect(state.notes).toEqual([]);
    expect(state.announced).toEqual([]);
  });
});

/** A direct payment of `shares` USDC to `address` (role 6): a fresh blind, its note and memo. */
function directPayment(address: string, shares: bigint) {
  const to = decodeSealAddress(address);
  const blind = randomBlind();
  const pre = h.precommitment(to.pk, blind);
  const cm = h.noteCommitment(USDC.id, shares.toString(), pre);
  const memo = sealNoteMemo(to.viewingKey, CHAIN, POOL, {
    position: USDC.id,
    shares,
    precommitment: pre,
    blind,
  });
  const file = {
    format: "seal-payment",
    stack: "hash-based",
    chainId: Number(CHAIN),
    pool: POOL,
    kind: "direct",
    position: USDC.id,
    shares: shares.toString(),
    commitment: cm,
    precommitment: pre,
    blind,
  } as const;
  return { blind, pre, cm, memo, file };
}

describe("a direct payment's memo", () => {
  it("adds an ordinary note with the sender's blind, with nothing to claim", async () => {
    const { w, state, deliver, save } = bob();
    const address = w.paymentAddress();
    expect(decodeSealAddress(address).pk).toBe(w.pk);
    const d = directPayment(address, 7n);
    const view = await deliver(d);
    expect(state.announced).toEqual([]);
    expect(await w.balances()).toEqual([
      { position: USDC, shares: 7n, notes: 1 },
    ]);
    expect(await w.payments()).toEqual([]);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0]).toEqual(state);
    expect(save.mock.calls[0][0].notes).not.toBe(state.notes);
    expect(state.notes).toEqual([
      {
        position: USDC.id,
        shares: "7",
        cm: d.cm.toLowerCase(),
        blind: d.blind,
        source: "direct",
      },
    ]);
    const [held] = w.notes(view);
    expect(held).toMatchObject({
      kind: "note",
      shares: 7n,
      index: 0,
      source: "direct",
    });
    await w.rebuild();
    expect(state.notes).toHaveLength(1);
  });

  it("gives two equal payments to one address unrelated commitments, and both arrive", async () => {
    const { w, state, deliver } = bob();
    const first = directPayment(w.paymentAddress(), 50n);
    const second = directPayment(w.paymentAddress(), 50n);
    expect(first.blind).not.toEqual(second.blind);
    expect(first.pre).not.toBe(second.pre);
    expect(first.cm).not.toBe(second.cm);
    const view = await deliver(first, second);
    expect(state.notes.map((n) => n.cm)).toEqual([
      first.cm.toLowerCase(),
      second.cm.toLowerCase(),
    ]);
    const held = w.notes(view);
    expect(held.map((n) => [n.kind, n.shares, n.index])).toEqual([
      ["note", 50n, 0],
      ["note", 50n, 3],
    ]);
    // Their nullifiers need Bob's key: they differ, and only Bob can compute them.
    expect(held[0].nf).not.toBe(held[1].nf);
  });

  it("is kept when the account is restored from its saved file", async () => {
    const { w, state, deliver } = bob();
    const d = directPayment(w.paymentAddress(), 9n);
    const view = await deliver(d);
    const saved = JSON.parse(JSON.stringify(state));
    const restored = new PositionWallet({ ...w.options, state: saved });
    expect(restored.notes(view)).toMatchObject([
      { kind: "note", shares: 9n, source: "direct", cm: d.cm.toLowerCase() },
    ]);
  });

  it("ignores a memo whose blind does not rebuild its precommitment with this key", async () => {
    const { w, state, deliver } = bob();
    const to = decodeSealAddress(w.paymentAddress());
    const blind = randomBlind();
    // Paid to Alice's key, but sealed to Bob's viewing key.
    const pre = h.precommitment(h.accountPk(ALICE), blind);
    const cm = h.noteCommitment(USDC.id, "3", pre);
    const memo = sealNoteMemo(to.viewingKey, CHAIN, POOL, {
      position: USDC.id,
      shares: 3n,
      precommitment: pre,
      blind,
    });
    await deliver({ cm, memo });
    expect(state.notes).toEqual([]);
    expect(state.announced).toEqual([]);
  });

  it.each(["late", "interrupted"])(
    "recovers a payment on the next sync when the first memo read was %s",
    async (kind) => {
      const { w, state, deliver, memos } = bob();
      const d = directPayment(w.paymentAddress(), 17n);
      const after = directPayment(w.paymentAddress(), 5n);
      const get = vi.spyOn(memos, "get");
      if (kind === "late") get.mockResolvedValueOnce(undefined);
      else get.mockRejectedValueOnce(new Error("Memo store: 503"));
      await deliver(d, after);
      expect(state.notes.map((n) => n.cm)).toEqual([after.cm]);
      expect(await w.balances()).toEqual([
        { position: USDC, shares: 22n, notes: 2 },
      ]);
      expect(get.mock.calls.map(([hash]) => hash)).toEqual([
        memoHash(d.memo),
        memoHash(after.memo),
        memoHash(d.memo),
      ]);
      await w.sync();
      expect(get).toHaveBeenCalledTimes(3);
    },
  );

  it("does not consume a memo retry when displaying orders for a synced view", async () => {
    const { w, memos, deliver } = bob();
    const get = vi.spyOn(memos, "get").mockResolvedValueOnce(undefined);
    const view = await deliver(directPayment(w.paymentAddress(), 17n));
    expect(w.intentsAt(view)).toEqual([]);
    expect(get).toHaveBeenCalledTimes(1);
    expect(w.notes(view)).toEqual([]);

    await w.intents();
    expect(get).toHaveBeenCalledTimes(2);
    expect(w.notes(view)).toMatchObject([{ shares: 17n }]);
  });

  it.each([404, 503])(
    "persists a checkpoint before a %i response across a wallet restart",
    async (status) => {
      let response = new Response(null, { status });
      const http = httpMemoStore("https://relayer.test/", async () => response);
      const { w, state, save, deliver, mine } = bob({
        get: http.get,
        put: async () => {},
      });
      const d = directPayment(w.paymentAddress(), 17n);
      // Saved positions stop before logs that aren't final.
      mine(KEPT_DEPTH + 1);
      await deliver(d);
      expect(state.notes).toEqual([]);
      const saved = save.mock.calls[0][0];
      expect(saved.memosScanned).toBe(1);
      response = new Response(Buffer.from(d.memo.slice(2), "hex"));
      const restored = new PositionWallet({
        ...w.options,
        state: saved,
        history: w.history,
      });
      expect(await restored.balances()).toEqual([
        { position: USDC, shares: 17n, notes: 1 },
      ]);
      expect(saved.memosScanned).toBe(2);
    },
  );

  it.each(["truncated", "wrong hash", "missing body"])(
    "recovers an older payment across restart after a 200 response with %s",
    async (kind) => {
      let response: Response;
      const http = httpMemoStore("https://relayer.test/", async () => response);
      const { w, mine, save, deliver, state } = bob({
        get: http.get,
        put: async () => {},
      });
      const payment = directPayment(w.paymentAddress(), 17n);
      const valid = Buffer.from(payment.memo.slice(2), "hex");
      const damaged = Buffer.from(valid);
      damaged[0] ^= 1;
      response = new Response(
        kind === "wrong hash"
          ? damaged
          : kind === "truncated"
            ? valid.subarray(1)
            : null,
      );
      mine(KEPT_DEPTH + 1);
      await deliver(payment);
      expect(state.notes).toEqual([]);
      const saved = save.mock.calls[0][0];
      expect(saved.memosScanned).toBe(1);
      response = new Response(valid);
      const restored = new PositionWallet({
        ...w.options,
        state: saved,
        history: w.history,
      });
      expect(await restored.balances()).toEqual([
        { position: USDC, shares: 17n, notes: 1 },
      ]);
      expect(saved.memosScanned).toBe(2);
    },
  );

  it("retries a failed historical read but accepts a definitive absence once the log is final and hours old", async () => {
    const { w, state, deliver, memos, mine } = bob();
    const missing = directPayment(w.paymentAddress(), 1n);
    const interrupted = directPayment(w.paymentAddress(), 2n);
    const get = vi.spyOn(memos, "get");
    get
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("Connection lost"));
    mine(MEMO_WAIT_SECONDS / 12);
    await deliver(missing, interrupted);
    expect(state.memosScanned).toBe(2);
    expect(await w.balances()).toEqual([
      { position: USDC, shares: 2n, notes: 1 },
    ]);
    expect(get.mock.calls.map(([hash]) => hash)).toEqual([
      memoHash(missing.memo),
      memoHash(interrupted.memo),
      memoHash(interrupted.memo),
    ]);
    expect(state.memosScanned).toBe(3);
    await w.rebuild();
    expect(await w.balances()).toEqual([
      { position: USDC, shares: 3n, notes: 2 },
    ]);
  });

  it("limits retries during an outage without blocking new transfers", async () => {
    const { w, deliver, memos, mine } = bob();
    const get = vi.spyOn(memos, "get");
    const unavailable = Array.from({ length: 65 }, (_, i) => ({
      cm: hex(500 + i),
      memo: hex(1000 + i),
    }));
    get.mockResolvedValue(undefined);
    await deliver(...unavailable);
    expect(get).toHaveBeenCalledTimes(65);
    await w.sync();
    expect(get).toHaveBeenCalledTimes(65 + 64);
    await w.sync();
    expect(get).toHaveBeenCalledTimes(65 + 64);
    mine();
    const d = directPayment(w.paymentAddress(), 3n);
    get.mockImplementation(async (hash) =>
      hash === memoHash(d.memo) ? d.memo : undefined,
    );
    await deliver(d);
    expect(get).toHaveBeenCalledTimes(65 + 64 + 64 + 1);
    expect(get.mock.calls.slice(129).map(([hash]) => hash)).toContain(
      memoHash(unavailable[64].memo),
    );
    expect(w.state.notes.map((n) => n.cm)).toEqual([d.cm]);
    // Final and six hours old: each is read once more, a window at a time, and given up.
    mine(MEMO_WAIT_SECONDS / 12);
    await w.sync();
    mine();
    await w.sync();
    expect(w.state.memosScanned).toBe(67);
  });

  it("shares the retry budget across simultaneous refreshes", async () => {
    const { w, deliver, memos, mine } = bob();
    const d = directPayment(w.paymentAddress(), 7n);
    const get = vi.spyOn(memos, "get").mockResolvedValue(undefined);
    await deliver(d);
    await Promise.all([w.sync(), w.sync(), w.sync()]);
    expect(get).toHaveBeenCalledTimes(2);
    mine();
    get.mockResolvedValue(d.memo);
    await Promise.all([w.sync(), w.sync()]);
    expect(get).toHaveBeenCalledTimes(3);
    expect(w.state.notes.map((n) => n.cm)).toEqual([d.cm]);
  });

  it("retries a failed save even when no more payments arrive", async () => {
    const { w, save, deliver } = bob();
    save.mockRejectedValueOnce(new Error("Store unavailable"));
    await expect(
      deliver(directPayment(w.paymentAddress(), 1n)),
    ).rejects.toThrow("Store unavailable");
    await w.sync();
    await w.sync();
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1][0]).toEqual(save.mock.calls[0][0]);
  });

  it("reads a replacement payment at the same log index after a reorganisation", async () => {
    const { w, deliver, memos, logs, mine } = bob();
    const first = directPayment(w.paymentAddress(), 3n);
    const replacement = directPayment(w.paymentAddress(), 7n);
    const get = vi.spyOn(memos, "get");
    await deliver(first);
    logs.pop();
    mine();
    await deliver(replacement);
    expect(await w.balances()).toEqual([
      { position: USDC, shares: 7n, notes: 1 },
    ]);
    expect(get.mock.calls.map(([hash]) => hash)).toEqual([
      memoHash(first.memo),
      memoHash(replacement.memo),
    ]);
  });

  it("keeps an imported payment out of the balance until the transfer appears", async () => {
    const { w, state, deliver } = bob();
    const d = directPayment(w.paymentAddress(), 17n);
    const { file } = d;
    await expect(w.importDirect(file)).resolves.toMatchObject({
      onChain: false,
    });
    expect(await w.balances()).toEqual([
      { position: USDC, shares: 0n, notes: 0 },
    ]);
    await deliver(d);
    await expect(w.importDirect(file)).resolves.toMatchObject({
      onChain: true,
    });
    expect(await w.balances()).toEqual([
      { position: USDC, shares: 17n, notes: 1 },
    ]);
    expect(state.notes).toHaveLength(1);
  });

  function requestedPayment(precommitment: string) {
    return {
      format: "seal-payment",
      stack: "hash-based",
      kind: "direct",
      chainId: Number(CHAIN),
      pool: POOL,
      position: USDC.id,
      shares: "17",
      commitment: h.noteCommitment(USDC.id, "17", precommitment),
      precommitment,
    } as const;
  }

  /** An RFQ precommitment as builds before #369 handed one out and saved it. */
  function legacyRfqRequest(byte: number) {
    const nonce = `0x${byte.toString(16).padStart(2, "0").repeat(16)}`;
    return {
      nonce,
      pre: h.requestPre(BOB, CHAIN, POOL, nonce).toLowerCase(),
      purpose: "rfq" as const,
      until: 1_900_000_000,
    };
  }

  it("uses the saved RFQ request to open a payment file without a blind", async () => {
    const { state } = bob();
    state.requests.push(legacyRfqRequest(7));
    const precommitment = state.requests[0].pre;
    const file = requestedPayment(precommitment);
    // The same account, restored without the request, cannot derive the opening.
    const restored = bob();
    await expect(restored.w.importDirect(file)).rejects.toThrow(
      /another account/,
    );
    expect(restored.save).not.toHaveBeenCalled();

    restored.state.requests.push(structuredClone(state.requests[0]));
    await expect(restored.w.importDirect(file)).resolves.toMatchObject({
      commitment: file.commitment,
      shares: 17n,
      onChain: false,
    });
    const [note] = restored.state.notes;
    expect(h.precommitment(restored.w.pk, note.blind!)).toBe(precommitment);
    // Re-importing the file cannot make an unconfirmed payment spendable.
    await restored.w.importDirect(file);
    expect(restored.state.notes).toHaveLength(1);
    expect(await restored.w.balances()).toEqual([
      { position: USDC, shares: 0n, notes: 0 },
    ]);
  });

  it("does not save a payment when the request nonce belongs to another quote", async () => {
    const { w, state, save } = bob();
    state.requests.push(legacyRfqRequest(7), legacyRfqRequest(8));
    const [first, second] = state.requests;
    const precommitment = first.pre;
    first.nonce = second.nonce;
    save.mockClear();
    await expect(
      w.importDirect(requestedPayment(precommitment)),
    ).rejects.toThrow("The precommitment is not this account's");
    expect(state.notes).toEqual([]);
    expect(save).not.toHaveBeenCalled();
  });

  it("leaves the wallet unchanged when a payment file belongs elsewhere", async () => {
    const { w, state, save } = bob();
    const d = directPayment(w.paymentAddress(), 17n);
    const { file } = d;
    await expect(w.importDirect({ ...file, chainId: 1 })).rejects.toThrow(
      /another pool/,
    );
    await expect(
      w.importDirect({
        ...file,
        precommitment: h.precommitment(h.accountPk(ALICE), d.blind),
      }),
    ).rejects.toThrow(/another account/);
    await expect(w.importDirect({ ...file, shares: "18" })).rejects.toThrow(
      /commitment does not match/,
    );
    expect(save).not.toHaveBeenCalled();
    expect(state.notes).toEqual([]);
    expect(() => new PositionWallet({ ...w.options, chainId: 1n })).toThrow(
      /another pool/,
    );
  });

  it("checks an attached direct memo before saving a payment file", async () => {
    const { w, state, save } = bob();
    const { file, memo, pre, blind } = directPayment(w.paymentAddress(), 17n);
    const seal = (extra: Pick<MemoNote, "blind" | "pending">) =>
      sealNoteMemo(wordKeys(BOB).viewing.publicKey, CHAIN, POOL, {
        position: USDC.id,
        shares: 17n,
        precommitment: pre,
        ...extra,
      });
    for (const other of [
      "",
      "0x",
      memo.slice(0, -1) + "z",
      directPayment(w.paymentAddress(), 17n).memo,
      seal({ blind: blind.map((x) => (x === 0 ? 1 : 0)) }),
      seal({ pending: { refundPk: h.accountPk(ALICE), rho: RHO } }),
    ]) {
      await expect(w.importDirect({ ...file, memo: other })).rejects.toThrow(
        "memo does not open to this note",
      );
    }
    expect(state.notes).toEqual([]);
    expect(save).not.toHaveBeenCalled();
    await w.importDirect({ ...file, memo });
    await w.importDirect({ ...file, memo: seal({}) });
    await w.importDirect(file);
    expect(state.notes).toHaveLength(1);
  });

  it("pays the same address on every pool", () => {
    const { w } = bob();
    const other = new PositionWallet({
      ...w.options,
      chainId: 1n,
      pool: "0x00000000000000000000000000000000000000b2",
      state: undefined,
    });
    expect(other.paymentAddress()).toBe(w.paymentAddress());
  });
});
