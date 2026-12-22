// An RFQ leg receives at the `credit.rho` owner of its first input, at an index given to no other
// desk or intent (SPEC §4.4), so a restore from the 24 words alone finds what the trade bought
// (§4.14), and no two requests can be linked by the precommitment. The leg
// is proved by the pinned prover, so its hint is the one the pool would log; the restore is the
// prover's own `rebuild` over the settlement's logs.
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { JsonRpcProvider, ZeroHash, getAddress, toBeHex } from "ethers";
import { loadNodeProver, treeRoot } from "./testProver.js";
import { PoolView, type PoolEvent } from "./history.js";
import { rfqTakerLeg, type RfqQuote } from "./market.js";
import { RFQ_DESKS, rfqTradeHash } from "./rfq.js";
import {
  PositionWallet,
  emptyPositionWalletState,
  type PositionWalletState,
} from "./wallet.js";
import { nodeProve, type Prove, type TransactResult } from "./types.js";

const h = await loadNodeProver();
const TAKER =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";
const MAKER =
  "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo vote";
const CHAIN = 11155111n;
const POOL = "0x00000000000000000000000000000000000000a1";
const ADAPTER = getAddress("0x00000000000000000000000000000000000000b1");
const USDC = {
  id: "0x0000000000000000000000000000000000000000000000000000000000000011",
  token: "0x0000000000000000000000000000000000000011",
  mode: "idle",
  symbol: "USDC",
  decimals: 6,
} as const;
const WETH = {
  id: "0x0000000000000000000000000000000000000000000000000000000000000022",
  token: "0x0000000000000000000000000000000000000022",
  mode: "idle",
  symbol: "WETH",
  decimals: 18,
} as const;
const word = (n: number) => toBeHex(n, 32);
const NOW = 1_000_000;
const SETTLED = word(0x5e7);

const registered: PoolEvent[] = [USDC, WETH].map((p, i) => ({
  event: "PositionRegistered",
  positionId: p.id,
  token: p.token,
  mode: 0,
  index: i,
  block: 1,
  tx: word(1 + i),
}));

/** A deposit the taker's words find by its hint, and the logs before the trade. */
function deposited(shares: bigint): PoolEvent[] {
  const note = h.depositNote(TAKER, CHAIN, POOL);
  const cm = h
    .noteCommitment(USDC.id, shares.toString(), note.pre!)
    .toLowerCase();
  return [
    ...registered,
    {
      event: "Deposit",
      positionId: USDC.id,
      cm,
      leaf: 0,
      amount: shares.toString(),
      shares: shares.toString(),
      hint: note.depositHint!,
      block: 2,
      index: 2,
      tx: word(3),
    },
  ];
}

/** A wallet of `words` over `logs` (read again at every sync), with no saved state by default. */
function walletOver(
  words: string,
  logs: () => PoolEvent[],
  prove?: Prove,
  state: PositionWalletState = emptyPositionWalletState(CHAIN, POOL),
) {
  const rpc = new JsonRpcProvider("http://127.0.0.1:1");
  onTestFinished(() => rpc.destroy());
  const saved: PositionWalletState[] = [];
  const w = new PositionWallet({
    chainId: CHAIN,
    pool: POOL,
    deploymentBlock: 0,
    positions: [USDC, WETH],
    adapters: { rfq: ADAPTER },
    rpc,
    words,
    helpers: h,
    prove: prove ?? nodeProve(h),
    proofsVerifiedByProver: true,
    state,
    save: async (next) => void saved.push(structuredClone(next)),
  });
  vi.spyOn(w.history, "sync").mockImplementation(
    async () =>
      new PoolView({ number: 9, hash: word(9), timestamp: NOW }, logs()),
  );
  (w as unknown as { pool: unknown }).pool = {
    currentRoot: async () =>
      treeRoot(
        h,
        logs().flatMap((l) => (l.event === "Deposit" ? [l.cm] : [])),
      ),
    nextIndex: async () =>
      BigInt(logs().filter((l) => l.event === "Deposit").length),
  };
  return { w, state, saved };
}

/** The `credit.rho` owner of index `index` of the taker's action over `nf0`. */
const creditPre = (w: PositionWallet, nf0: string, index: number) =>
  h
    .precommitment(
      w.pk,
      h.noteSecret(TAKER, CHAIN, POOL, "credit.rho", nf0, index),
    )
    .toLowerCase();

/** The settlement: the maker's leg pays `takerNote` first, then the taker's leg runs. */
function settlement(
  before: PoolEvent[],
  taker: TransactResult,
  takerNote: string,
) {
  const first = before.filter((l) => l.event === "Deposit").length;
  const legs: PoolEvent[] = [
    {
      event: "Transact",
      index: 10,
      block: 3,
      tx: SETTLED,
      firstIndex: first,
      cm: [takerNote, word(0xc1), word(0xc2)],
      nf: [word(0xd1), word(0xd2)],
      memoHash: word(0xe1),
      hint: ZeroHash,
    },
    {
      event: "Transact",
      index: 11,
      block: 3,
      tx: SETTLED,
      firstIndex: first + 3,
      cm: taker.cm,
      nf: taker.nf,
      memoHash: taker.memoHash,
      hint: taker.hint,
    },
  ];
  return [...before, ...legs];
}

/** A quote paying `bought` WETH for `sold` USDC, the taker paid at `receive`. */
function quoteFor(receive: string, sold: bigint, bought: bigint) {
  const makerPre = h.requestPre(MAKER, CHAIN, POOL, `0x${"07".repeat(16)}`);
  const makerNote = h.noteCommitment(USDC.id, sold.toString(), makerPre);
  const takerNote = h
    .noteCommitment(WETH.id, bought.toString(), receive)
    .toLowerCase();
  const terms = {
    makerNote,
    takerNote,
    deadline: BigInt(NOW + 600),
    nonce: word(0x99),
  };
  const quote: RfqQuote = {
    quoteId: "q",
    maker: "desk",
    adapter: ADAPTER,
    chainId: CHAIN.toString(),
    sellPosition: USDC.id,
    buyPosition: WETH.id,
    sellShares: sold.toString(),
    buyShares: bought.toString(),
    makerPrecommitment: makerPre,
    takerPrecommitment: receive,
    nonce: terms.nonce,
    deadline: terms.deadline.toString(),
    validUntil: (NOW + 60).toString(),
    makerNote,
    takerNote,
    tradeHash: rfqTradeHash(CHAIN, ADAPTER, terms),
  };
  return { quote, makerPre, takerNote };
}

/** The pinned prover, keeping the last statement it proved. */
function recording() {
  const seen: { proved?: TransactResult } = {};
  const prove = (async (kind: "transact", witness: never) => {
    const reply = await nodeProve(h)(kind, witness);
    seen.proved = reply.result as TransactResult;
    return reply;
  }) as Prove;
  return { prove, seen };
}

describe("an RFQ trade restored from the words", () => {
  it("finds what the taker bought: it was paid to its first input's credit.rho owner", async () => {
    const logs = deposited(1_000_000n);
    const { prove, seen } = recording();
    const { w, state } = walletOver(TAKER, () => logs, prove);
    await w.sync();

    const sold = 400_000n;
    const ask = await w.rfqReceive(USDC.id, sold);
    expect(ask.notes).toHaveLength(1);
    expect(ask.precommitments).toEqual([ask.precommitment]);

    const bought = 123_456_789n;
    const { quote, makerPre, takerNote } = quoteFor(
      ask.precommitment,
      sold,
      bought,
    );
    // Another precommitment than the first input's owner is refused before any proof.
    await expect(
      w.proveRfqLeg(
        rfqTakerLeg({ ...quote, takerPrecommitment: makerPre }, ask.notes),
      ),
    ).rejects.toThrow("not made for these notes");
    expect(seen.proved).toBeUndefined();

    const leg = await w.proveRfqLeg(rfqTakerLeg(quote, ask.notes));
    expect(leg.tradeHash).toBe(quote.tradeHash.toLowerCase());
    expect(leg.receives).toBe(takerNote);
    // The received note is the words', not the saved state's.
    expect(state.notes).toEqual([]);
    expect(state.legs).toHaveLength(1);
    // Its first nullifier is the named note's, whose `credit.rho` owner the maker pays: index 1.
    const first = w.notes(await w.sync()).find((n) => n.cm === ask.notes[0])!;
    expect(seen.proved!.nf[0].toLowerCase()).toBe(first.nf);
    expect(creditPre(w, first.nf, 1)).toBe(ask.precommitment);

    // A device that knows nothing but the words reads the pool's logs after settlement.
    const after = settlement(logs, seen.proved!, takerNote);
    const restored = walletOver(TAKER, () => after);
    const balances = await restored.w.balances();
    const of = (id: string) =>
      balances.find((b) => b.position.id === id)?.shares;
    expect(of(WETH.id)).toBe(bought);
    expect(of(USDC.id)).toBe(1_000_000n - sold);
    expect(restored.state.notes).toEqual([]);

    // Paid instead to a `request.rho` precommitment, as earlier builds handed out, it is lost.
    const legacyPre = h.requestPre(TAKER, CHAIN, POOL, `0x${"08".repeat(16)}`);
    const legacy = settlement(
      logs,
      seen.proved!,
      h.noteCommitment(WETH.id, bought.toString(), legacyPre).toLowerCase(),
    );
    const lost = walletOver(TAKER, () => legacy);
    const without = await lost.w.balances();
    expect(without.find((b) => b.position.id === WETH.id)?.shares).toBe(0n);
  }, 300_000);

  it("gives each desk asked its own precommitment, and finds the trade of any of them", async () => {
    const logs = deposited(1_000_000n);
    const { prove, seen } = recording();
    const { w } = walletOver(TAKER, () => logs, prove);
    await w.sync();

    const sold = 250_000n;
    const ask = await w.rfqReceive(USDC.id, sold, 3);
    expect(ask.precommitment).toBe(ask.precommitments[0]);
    const [first] = w.spendable(await w.sync(), USDC.id);
    expect(ask.precommitments).toEqual(
      [1, 2, 3].map((index) => creditPre(w, first.nf, index)),
    );
    // The prover's index bound is the SDK's: a restore tries exactly these.
    expect(() =>
      h.noteSecret(TAKER, CHAIN, POOL, "credit.rho", first.nf, RFQ_DESKS - 1),
    ).not.toThrow();
    expect(() =>
      h.noteSecret(TAKER, CHAIN, POOL, "credit.rho", first.nf, RFQ_DESKS),
    ).toThrow();
    await expect(w.rfqReceive(USDC.id, sold, RFQ_DESKS)).rejects.toThrow(
      RangeError,
    );

    // The third desk's quote wins.
    const bought = 987_654_321n;
    const { quote, takerNote } = quoteFor(ask.precommitments[2], sold, bought);
    const leg = await w.proveRfqLeg(rfqTakerLeg(quote, ask.notes));
    expect(leg.receives).toBe(takerNote);
    expect(seen.proved!.nf[0].toLowerCase()).toBe(first.nf);

    const restored = walletOver(TAKER, () =>
      settlement(logs, seen.proved!, takerNote),
    );
    const balances = await restored.w.balances();
    const of = (id: string) =>
      balances.find((b) => b.position.id === id)?.shares;
    expect(of(WETH.id)).toBe(bought);
    expect(of(USDC.id)).toBe(1_000_000n - sold);
  }, 300_000);

  it("never gives a desk an intent's precommitment, or one given before, even after a reload", async () => {
    const logs = deposited(1_000_000n);
    const { w, saved } = walletOver(TAKER, () => logs);
    const [first] = w.spendable(await w.sync(), USDC.id);
    // What an intent over the same note publishes as its `receivePrecommitment`.
    const intent = creditPre(w, first.nf, 0);

    // Two asks at once, then two after a reload over what the first two saved.
    const given = (
      await Promise.all([
        w.rfqReceive(USDC.id, 100n, 2),
        w.rfqReceive(USDC.id, 200n, 2),
      ])
    ).flatMap((ask) => ask.precommitments);
    const reloaded = walletOver(TAKER, () => logs, undefined, saved.at(-1));
    await reloaded.w.sync();
    for (const desks of [2, 3])
      given.push(
        ...(await reloaded.w.rfqReceive(USDC.id, 100n, desks)).precommitments,
      );
    expect(given).toHaveLength(9);
    expect(new Set(given).size).toBe(9);
    expect(given).not.toContain(intent);
    expect(given.slice(0, RFQ_DESKS - 1)).toEqual(
      Array.from({ length: RFQ_DESKS - 1 }, (_, i) =>
        creditPre(w, first.nf, i + 1),
      ),
    );

    // Every record is one an earlier build reads: a 16-byte nonce and that nonce's own `pre`.
    // Only the two past the indices hold what a desk was given, and lapse.
    const { requests } = reloaded.state;
    expect(requests).toHaveLength(9);
    for (const { nonce, pre, purpose } of requests) {
      expect(nonce).toMatch(/^0x[0-9a-f]{32}$/);
      expect(h.requestPre(TAKER, CHAIN, POOL, nonce).toLowerCase()).toBe(pre);
      expect(purpose).toBe("rfq");
    }
    expect(requests.filter((r) => given.includes(r.pre))).toEqual(
      requests.slice(RFQ_DESKS - 1),
    );
    expect(requests.map((r) => r.until)).toEqual([
      ...Array(RFQ_DESKS - 1).fill(undefined),
      NOW + 3600,
      NOW + 3600,
    ]);
  });

  it("forgets a note's used indices once it is spent, and an ask it couldn't save", async () => {
    let logs = deposited(1_000_000n);
    const { prove, seen } = recording();
    const { w, state } = walletOver(TAKER, () => logs, prove);
    await w.sync();
    const sold = 400_000n;
    const ask = await w.rfqReceive(USDC.id, sold, 3);
    const { quote, takerNote } = quoteFor(ask.precommitment, sold, 5n);
    await w.proveRfqLeg(rfqTakerLeg(quote, ask.notes));
    const old = state.requests.map((r) => r.nonce);
    expect(old).toHaveLength(3);

    // The change is the only USDC note once the trade settles. An ask that can't be saved leaves
    // no mark, so the same index is given out by the next one.
    logs = settlement(logs, seen.proved!, takerNote);
    await w.sync();
    const save = vi
      .spyOn(w as unknown as { save(): Promise<void> }, "save")
      .mockRejectedValueOnce(new Error("full"));
    await expect(w.rfqReceive(USDC.id, sold)).rejects.toThrow("full");
    expect(state.requests).toEqual([]);
    save.mockRestore();
    const next = await w.rfqReceive(USDC.id, sold);
    expect(state.requests).toHaveLength(1);
    expect(old).not.toContain(state.requests[0].nonce);
    const [change] = w.spendable(await w.sync(), USDC.id);
    expect(next.precommitment).toBe(creditPre(w, change.nf, 1));
  }, 300_000);

  it("saves the note a trade pays once its first input's indices are used up", async () => {
    const logs = deposited(1_000_000n);
    const { prove, seen } = recording();
    const { w, state } = walletOver(TAKER, () => logs, prove);
    await w.sync();
    const sold = 300_000n;
    await w.rfqReceive(USDC.id, sold, RFQ_DESKS - 1);
    const ask = await w.rfqReceive(USDC.id, sold);

    const bought = 555_555n;
    const { quote, takerNote } = quoteFor(ask.precommitment, sold, bought);
    await w.proveRfqLeg(rfqTakerLeg(quote, ask.notes));
    expect(state.notes).toMatchObject([{ cm: takerNote, source: "rfq" }]);

    // The words alone miss it; the account document has it.
    const after = settlement(logs, seen.proved!, takerNote);
    const held = async (saved?: PositionWalletState) =>
      (
        await walletOver(TAKER, () => after, undefined, saved).w.balances()
      ).find((b) => b.position.id === WETH.id)?.shares;
    expect(await held()).toBe(0n);
    expect(await held(structuredClone(state))).toBe(bought);
  }, 300_000);
});
