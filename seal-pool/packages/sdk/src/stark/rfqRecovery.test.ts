// An RFQ leg receives at the `credit.rho` owner of its first input (SPEC §4.4), as an intent's
// credit does, so a restore from the 24 words alone finds what the trade bought (§4.14). The leg
// is proved by the pinned prover, so its hint is the one the pool would log; the restore is the
// prover's own `rebuild` over the settlement's logs.
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { JsonRpcProvider, ZeroHash, getAddress, toBeHex } from "ethers";
import { loadNodeProver } from "./testProver.js";
import { PoolView, type PoolEvent } from "./history.js";
import { rfqTakerLeg, type RfqQuote } from "./market.js";
import { rfqTradeHash } from "./rfq.js";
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
/** The root the stub pool reports; the prover's own is put in its place (not what's tested). */
const ROOT = word(0x7007);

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

/** A wallet of `words` over `logs` (read again at every sync), with no saved state. */
function walletOver(words: string, logs: () => PoolEvent[], prove?: Prove) {
  const rpc = new JsonRpcProvider("http://127.0.0.1:1");
  onTestFinished(() => rpc.destroy());
  const state: PositionWalletState = emptyPositionWalletState(CHAIN, POOL);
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
    save: async () => {},
  });
  vi.spyOn(w.history, "sync").mockImplementation(
    async () =>
      new PoolView({ number: 9, hash: word(9), timestamp: NOW }, logs()),
  );
  (w as unknown as { pool: unknown }).pool = {
    currentRoot: async () => ROOT,
    nextIndex: async () =>
      BigInt(logs().filter((l) => l.event === "Deposit").length),
  };
  return { w, state };
}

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

describe("an RFQ trade restored from the words", () => {
  it("finds what the taker bought: it was paid to its first input's credit.rho owner", async () => {
    const logs = deposited(1_000_000n);
    let proved: TransactResult | undefined;
    const prove = (async (kind: "transact", witness: never) => {
      const reply = await nodeProve(h)(kind, witness);
      proved = reply.result as TransactResult;
      return { ...reply, result: { ...reply.result, root: ROOT } };
    }) as Prove;
    const { w, state } = walletOver(TAKER, () => logs, prove);
    await w.sync();

    const sold = 400_000n;
    const ask = await w.rfqReceive(USDC.id, sold);
    expect(ask.notes).toHaveLength(1);
    // Nothing is saved: the same words and notes give the same precommitment after a reload.
    expect(state.requests).toEqual([]);
    const reloaded = walletOver(TAKER, () => logs);
    await reloaded.w.sync();
    expect(await reloaded.w.rfqReceive(USDC.id, sold)).toEqual(ask);

    const bought = 123_456_789n;
    const makerPre = h.requestPre(MAKER, CHAIN, POOL, `0x${"07".repeat(16)}`);
    const makerNote = h.noteCommitment(USDC.id, sold.toString(), makerPre);
    const takerNote = h
      .noteCommitment(WETH.id, bought.toString(), ask.precommitment)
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
      takerPrecommitment: ask.precommitment,
      nonce: terms.nonce,
      deadline: terms.deadline.toString(),
      validUntil: (NOW + 60).toString(),
      makerNote,
      takerNote,
      tradeHash: rfqTradeHash(CHAIN, ADAPTER, terms),
    };
    // Another precommitment than the first input's owner is refused before any proof.
    await expect(
      w.proveRfqLeg(
        rfqTakerLeg({ ...quote, takerPrecommitment: makerPre }, ask.notes),
      ),
    ).rejects.toThrow("not made for these notes");
    expect(proved).toBeUndefined();

    const leg = await w.proveRfqLeg(rfqTakerLeg(quote, ask.notes));
    expect(leg.tradeHash).toBe(quote.tradeHash.toLowerCase());
    expect(leg.receives).toBe(takerNote);
    // The received note is the words', not the saved state's.
    expect(state.notes).toEqual([]);
    expect(state.legs).toHaveLength(1);
    // Its first nullifier is the named note's, whose `credit.rho` owner the maker pays.
    const first = w.notes(await w.sync()).find((n) => n.cm === ask.notes[0])!;
    expect(proved!.nf[0].toLowerCase()).toBe(first.nf);
    const blind = h.noteSecret(TAKER, CHAIN, POOL, "credit.rho", first.nf, 0);
    expect(h.precommitment(w.pk, blind).toLowerCase()).toBe(ask.precommitment);

    // A device that knows nothing but the words reads the pool's logs after settlement.
    const after = settlement(logs, proved!, takerNote);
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
      proved!,
      h.noteCommitment(WETH.id, bought.toString(), legacyPre).toLowerCase(),
    );
    const lost = walletOver(TAKER, () => legacy);
    const without = await lost.w.balances();
    expect(without.find((b) => b.position.id === WETH.id)?.shares).toBe(0n);
  }, 300_000);
});
