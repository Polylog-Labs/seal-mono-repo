// A pending payment to an account's key arrives by its memo alone (role 5, SPEC §4.13): the
// memo carries the note's refund key and rho, so the receiver rebuilds `pendPre` with its own key
// and holds the payment to claim, with no payment file. A direct payment (role 6) carries the
// blind its sender drew, so it lands in the balance with nothing to claim.
import { describe, expect, it } from "vitest";
import { JsonRpcProvider } from "ethers";
import { loadNodeProver } from "./testProver.js";
import { memoHash, randomBlind, sealNoteMemo, wordKeys } from "./memo.js";
import { decodeSealAddress } from "./address.js";
import { PositionWallet, emptyPositionWalletState } from "./wallet.js";
import type { PoolView } from "./history.js";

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
  mode: 0,
  symbol: "USDC",
  decimals: 6,
} as const;
const RHO = [11, 12, 13, 14, 15, 16, 17];
const FILLER = `0x${"00".repeat(31)}01`;

function bob() {
  const state = emptyPositionWalletState(CHAIN, POOL);
  const w = new PositionWallet({
    chainId: CHAIN,
    pool: POOL,
    deploymentBlock: 0,
    positions: [USDC as never],
    rpc: new JsonRpcProvider("http://127.0.0.1:1"),
    words: BOB,
    helpers: h as never,
    prove: (() => {
      throw new Error("no proofs here");
    }) as never,
    state,
    save: async () => {},
  });
  return { w, state };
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
  const log = {
    event: "Transact",
    cm: [cm, FILLER, FILLER],
    memoHash: memoHash(memo),
  };
  return { alicePk, pre, cm, memo, log };
}

const view = (cm: string) =>
  ({
    time: 1,
    positions: [USDC.id],
    rebuildLogs: () => ({ positions: [USDC.id], logs: [] }),
    indicesOf: (c: string) => (c.toLowerCase() === cm.toLowerCase() ? [4] : []),
    isSpent: () => false,
  }) as unknown as PoolView;

const open = (w: PositionWallet, log: unknown, memo: string) =>
  (w as unknown as { openMemo(log: unknown, memo: string): boolean }).openMemo(
    log,
    memo,
  );

describe("a pending payment's memo", () => {
  it("makes the payment claimable with no payment file", () => {
    const { w, state } = bob();
    const t = transfer(w.pk, () => ({
      pending: { refundPk: h.accountPk(ALICE), rho: RHO },
    }));
    expect(open(w, t.log, t.memo)).toBe(true);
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
    const [held] = w.notes(view(t.cm));
    expect(held).toMatchObject({ kind: "claimable", shares: 5n, index: 4 });
    // Until it is claimed it is no input to anything: its sender, who holds its opening, would
    // see the action that spent it. Withdrawals, swaps, quotes and payments pick from `spendable`.
    expect(w.spendable(view(t.cm), USDC.id)).toEqual([]);
    // The same memo read again adds nothing.
    expect(open(w, t.log, t.memo)).toBe(false);
    expect(state.notes).toHaveLength(1);
  });

  it("takes over a payment an older memo only announced", () => {
    const { w, state } = bob();
    const old = transfer(w.pk, () => ({}));
    expect(open(w, old.log, old.memo)).toBe(true);
    expect(state.announced.map((a) => a.cm)).toEqual([old.cm]);
    const now = transfer(w.pk, () => ({
      pending: { refundPk: h.accountPk(ALICE), rho: RHO },
    }));
    expect(open(w, now.log, now.memo)).toBe(true);
    expect(state.announced).toEqual([]);
    expect(state.notes.map((n) => n.cm)).toEqual([now.cm.toLowerCase()]);
  });

  it("only announces a payment whose opening does not rebuild its precommitment", () => {
    const { w, state } = bob();
    const t = transfer(w.pk, () => ({
      pending: { refundPk: h.accountPk(ALICE), rho: [1, 2, 3, 4, 5, 6, 7] },
    }));
    expect(open(w, t.log, t.memo)).toBe(true);
    expect(state.notes).toEqual([]);
    expect(state.announced.map((a) => a.cm)).toEqual([t.cm]);
  });

  it("is ignored when the log did not insert its note", () => {
    const { w, state } = bob();
    const t = transfer(w.pk, () => ({
      pending: { refundPk: h.accountPk(ALICE), rho: RHO },
    }));
    expect(open(w, { ...t.log, cm: [FILLER, FILLER, FILLER] }, t.memo)).toBe(
      false,
    );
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
  const log = {
    event: "Transact",
    cm: [cm, FILLER, FILLER],
    memoHash: memoHash(memo),
  };
  return { blind, pre, cm, memo, log };
}

/** A view whose leaves are `cms`, at indices 4, 5, … */
const leaves = (...cms: string[]) =>
  ({
    time: 1,
    positions: [USDC.id],
    rebuildLogs: () => ({ positions: [USDC.id], logs: [] }),
    indicesOf: (c: string) => {
      const i = cms.findIndex((cm) => cm.toLowerCase() === c.toLowerCase());
      return i < 0 ? [] : [4 + i];
    },
    isSpent: () => false,
  }) as unknown as PoolView;

describe("a direct payment's memo", () => {
  it("adds an ordinary note with the sender's blind, with nothing to claim", () => {
    const { w, state } = bob();
    const address = w.paymentAddress();
    expect(decodeSealAddress(address).pk).toBe(w.pk);
    const d = directPayment(address, 7n);
    expect(open(w, d.log, d.memo)).toBe(true);
    expect(state.announced).toEqual([]);
    expect(state.notes).toEqual([
      {
        position: USDC.id,
        shares: "7",
        cm: d.cm.toLowerCase(),
        blind: d.blind,
        source: "direct",
      },
    ]);
    const [held] = w.notes(leaves(d.cm));
    expect(held).toMatchObject({
      kind: "note",
      shares: 7n,
      index: 4,
      source: "direct",
    });
    expect(open(w, d.log, d.memo)).toBe(false);
  });

  it("gives two equal payments to one address unrelated commitments, and both arrive", () => {
    const { w, state } = bob();
    const first = directPayment(w.paymentAddress(), 50n);
    const second = directPayment(w.paymentAddress(), 50n);
    expect(first.blind).not.toEqual(second.blind);
    expect(first.pre).not.toBe(second.pre);
    expect(first.cm).not.toBe(second.cm);
    expect(open(w, first.log, first.memo)).toBe(true);
    expect(open(w, second.log, second.memo)).toBe(true);
    expect(state.notes.map((n) => n.cm)).toEqual([
      first.cm.toLowerCase(),
      second.cm.toLowerCase(),
    ]);
    const held = w.notes(leaves(first.cm, second.cm));
    expect(held.map((n) => [n.kind, n.shares, n.index])).toEqual([
      ["note", 50n, 4],
      ["note", 50n, 5],
    ]);
    // Their nullifiers need Bob's key: they differ, and only Bob can compute them.
    expect(held[0].nf).not.toBe(held[1].nf);
  });

  it("is kept when the account is restored from its saved file", () => {
    const { w, state } = bob();
    const d = directPayment(w.paymentAddress(), 9n);
    expect(open(w, d.log, d.memo)).toBe(true);
    const saved = JSON.parse(JSON.stringify(state));
    const restored = new PositionWallet({ ...w.options, state: saved });
    expect(restored.notes(leaves(d.cm))).toMatchObject([
      { kind: "note", shares: 9n, source: "direct", cm: d.cm.toLowerCase() },
    ]);
  });

  it("ignores a memo whose blind does not rebuild its precommitment with this key", () => {
    const { w, state } = bob();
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
    const log = { event: "Transact", cm: [cm, FILLER, FILLER], memoHash: memoHash(memo) };
    expect(open(w, log, memo)).toBe(false);
    expect(state.notes).toEqual([]);
    expect(state.announced).toEqual([]);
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
