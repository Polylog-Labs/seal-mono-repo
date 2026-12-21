// A batch slot the relayer reports skipped, released or expired can still settle until its deadline:
// the pool checks a skipped row again whenever its certified batch is sent again (SPEC §B.4
// Retries), and a relayer that dropped a slot still holds its proof. So the wallet keeps the slot's
// notes until the chain ends it. Freed early, they would fund a second payment over other
// nullifiers while the first could still land (#380).
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { JsonRpcProvider, toBeHex } from "ethers";
import { loadNodeProver } from "./testProver.js";
import { PoolView, type PoolEvent } from "./history.js";
import { inFlightId, type InFlightRecord } from "./inFlight.js";
import { PositionWallet, emptyPositionWalletState } from "./wallet.js";

const h = await loadNodeProver();
const WORDS =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";
const CHAIN = 11155111n;
const POOL = "0x00000000000000000000000000000000000000a1";
const USDC = {
  id: "0x0000000000000000000000000000000000000000000000000000000000000011",
  token: "0x0000000000000000000000000000000000000011",
  mode: "idle",
  symbol: "USDC",
  decimals: 6,
} as const;
const word = (n: number) => toBeHex(n, 32);
const NOW = 1_000_000;
const DEADLINE = NOW + 3600;

/** A wallet whose one deposit its words find, over a chain whose time and logs the test sets. */
function account() {
  const note = h.depositNote(WORDS, CHAIN, POOL);
  const logs: PoolEvent[] = [
    {
      event: "PositionRegistered",
      positionId: USDC.id,
      token: USDC.token,
      mode: 0,
      index: 0,
      block: 1,
      tx: word(1),
    },
    {
      event: "Deposit",
      positionId: USDC.id,
      cm: h.noteCommitment(USDC.id, "500", note.pre!).toLowerCase(),
      leaf: 0,
      amount: "500",
      shares: "500",
      hint: note.depositHint!,
      block: 2,
      index: 1,
      tx: word(2),
    },
  ];
  const chain = { time: NOW, logs };
  const rpc = new JsonRpcProvider("http://127.0.0.1:1");
  onTestFinished(() => rpc.destroy());
  const w = new PositionWallet({
    chainId: CHAIN,
    pool: POOL,
    deploymentBlock: 0,
    positions: [USDC],
    rpc,
    words: WORDS,
    helpers: h,
    prove: vi.fn(),
    state: emptyPositionWalletState(CHAIN, POOL),
    save: async () => {},
  });
  vi.spyOn(w.history, "sync").mockImplementation(
    async () =>
      new PoolView({ number: 9, hash: word(9), timestamp: chain.time }, [
        ...chain.logs,
      ]),
  );
  return { w, chain };
}

/** The account's withdrawal of its note, queued as a batch slot. */
async function queued(w: PositionWallet) {
  const [note] = w.spendable(await w.sync(), USDC.id);
  const nullifiers = [note.nf, word(0xdd)];
  const commitments = [word(0xc0), word(0xc1), word(0xc2)];
  const record: InFlightRecord = {
    id: inFlightId(nullifiers, commitments),
    operation: "withdraw",
    state: "submitted",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    deadline: BigInt(DEADLINE),
    nullifiers,
    commitments,
    notes: [note.cm],
    via: "relayer",
    route: "batch",
    quoteId: "slot",
  };
  w.state.inFlight.push(record);
  return { note, record };
}

const relayer = (state: string, reason?: string) => ({
  followBatch: async () => ({ state, ...(reason ? { reason } : {}) }),
});

describe("a batch slot that did not settle", () => {
  it.each([
    ["skipped", "aave_unavailable"],
    ["skipped", "refund_early"],
    ["skipped", "unknown_root"],
    ["released", "root_changed"],
    ["expired", undefined],
  ])("keeps its notes until its deadline (%s, %s)", async (state, reason) => {
    const { w, chain } = account();
    const { note, record } = await queued(w);
    expect(w.spendable(await w.sync(), USDC.id)).toEqual([]);

    const status = await w.followBatch(record.id, relayer(state, reason));
    expect(status.state).toBe(state);
    // The relayer's wait is over; the slot's is not. A new payment can't take these notes.
    const open = w.state.inFlight.find((r) => r.id === record.id)!;
    expect(open.released).toBeUndefined();
    expect(open.state).toBe("submitted");
    expect(w.spendable(await w.sync(), USDC.id)).toEqual([]);

    chain.time = DEADLINE;
    expect(w.spendable(await w.sync(), USDC.id)).toEqual([]);
    // Past its deadline the pool skips it for good: its notes are free again.
    chain.time = DEADLINE + 1;
    const later = await w.sync();
    expect(w.state.inFlight[0].state).toBe("expired");
    expect(w.spendable(later, USDC.id).map((n) => n.nf)).toEqual([note.nf]);
  });

  it("lets them go once the chain shows the slot replaced", async () => {
    const { w, chain } = account();
    const { note, record } = await queued(w);
    await w.followBatch(record.id, relayer("skipped", "aave_unavailable"));
    // Another statement spent the note (a `sendNow`): the slot can never settle now.
    chain.logs.push({
      event: "Transact",
      index: 5,
      block: 3,
      tx: word(0x5e7),
      firstIndex: 1,
      cm: [word(0xa0), word(0xa1), word(0xa2)],
      nf: [note.nf, word(0xee)],
      memoHash: word(0xe1),
      hint: word(0),
    });
    await w.sync();
    expect(w.state.inFlight[0].state).toBe("replaced");
  });
});
