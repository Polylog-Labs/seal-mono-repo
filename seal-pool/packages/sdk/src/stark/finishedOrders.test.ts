// An order's proof is about 160 KB in the saved account. It goes once the order can't fill any more.
import { expect, it, vi } from "vitest";
import { JsonRpcProvider, toBeHex } from "ethers";
import { PoolView, type PoolEvent } from "./history.js";
import type { InFlightRecord } from "./inFlight.js";
import { loadNodeProver } from "./testProver.js";
import {
  PositionWallet,
  emptyPositionWalletState,
  type IntentRecord,
} from "./wallet.js";

const h = await loadNodeProver();
const CHAIN = 11155111n;
const POOL = "0x00000000000000000000000000000000000000a1";
const hex = (n: number) => toBeHex(n, 32);
const PROOF = "0x" + "ab".repeat(64);

const order = (n: number, extra: Partial<IntentRecord> = {}): IntentRecord => ({
  id: hex(n),
  adapter: toBeHex(0xb2, 20),
  intent: {
    terms: {
      sellPosition: hex(0x11),
      sellShares: 100n,
      buyPosition: hex(0x12),
      startAmount: 120n,
      endAmount: 110n,
      auctionStart: 1_000n,
      auctionEnd: 1_500n,
      expiresAt: 2_000n,
      receivePrecommitment: hex(0x42),
      nonce: hex(0x43),
    },
    proof: PROOF,
    pv: Array.from({ length: 76 }, () => 0n),
    memoHash: hex(0x44),
    hint: hex(0x45),
  },
  nullifiers: [hex(0x1000 + n)],
  receivePre: hex(0x42),
  expiresAt: 2_000,
  ...extra,
});

it("drops the proof of a filled, cancelled or expired order and keeps an open one's", async () => {
  const state = emptyPositionWalletState(CHAIN, POOL);
  state.intents = [
    order(1),
    order(2),
    order(3, { cancelled: hex(0x99) }),
    order(4, { expiresAt: 1_100 }),
    order(5, { cancelled: "pending" }),
  ];
  const before = structuredClone(state.intents);
  const save = vi.fn(async () => {});
  const rpc = new JsonRpcProvider("http://127.0.0.1:1");
  rpc.destroy();
  const wallet = new PositionWallet({
    chainId: CHAIN,
    pool: POOL,
    deploymentBlock: 0,
    positions: [],
    rpc,
    words: "abandon ".repeat(23) + "art",
    helpers: h,
    prove: (() => {
      throw new Error("unused");
    }) as never,
    state,
    save,
  });
  const spends: PoolEvent = {
    event: "Transact",
    nf: [hex(0x1002), hex(0x1003)],
    cm: [hex(0x2001), hex(0x2002), hex(0x2003)],
    firstIndex: 0,
    memoHash: hex(0),
    hint: hex(0),
    index: 0,
    block: 1,
    tx: hex(0x99),
  };
  vi.spyOn(wallet.history, "sync").mockImplementation(
    async () =>
      new PoolView({ number: 7, hash: hex(7), timestamp: 1_200 }, [spends]),
  );
  const view = await wallet.sync();
  expect(state.intents.map((i) => i.intent.proof)).toEqual([
    PROOF,
    "0x",
    "0x",
    "0x",
    PROOF,
  ]);
  // Only the proof goes: the order's history reads the rest.
  expect(
    state.intents.map((i) => ({
      ...i,
      intent: { ...i.intent, proof: PROOF },
    })),
  ).toEqual(before);
  expect(wallet.intentsAt(view).map((i) => i.status)).toEqual([
    "open",
    "filled",
    "cancelled",
    "expired",
    // Asked for, but nothing spent its note: a solver can still fill it.
    "open",
  ]);
  // Its cancellation landed after the app closed: only the in-flight record says so.
  state.inFlight = [
    { state: "mined", nullifiers: [hex(0x1002)] } as InFlightRecord,
  ];
  expect(wallet.intentsAt(view)[1].status).toBe("cancelled");
  expect(save).toHaveBeenCalledTimes(1);
  await wallet.sync();
  expect(save).toHaveBeenCalledTimes(1);
});
