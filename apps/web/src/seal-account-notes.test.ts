import { describe, expect, it } from "vitest";
import type { Provider } from "ethers";
import type { PositionWallet } from "@seal-pool/sdk/stark";
import { SealAccountWallet } from "./seal-account";

const USDC = "0x" + "11".padStart(64, "0");
// Equal-amount deposits to one deposit address: one commitment at three leaves.
const CM = "0x" + "ab".padStart(64, "0");
const nf = (index: number) => "0x" + index.toString(16).padStart(64, "0");

function account(spent: number[], inFlightNullifiers: string[] = []) {
  const held = [0, 1, 2].map((index) => ({
    file: { sk: [1n] },
    position: USDC,
    shares: 30n,
    index,
    cm: CM,
    nf: nf(index),
    spent: spent.includes(index),
    kind: "note" as const,
    source: "received" as const,
  }));
  const inFlight = inFlightNullifiers.length
    ? [
        {
          id: "0x01",
          operation: "transfer",
          state: "submitted",
          createdAt: 0,
          updatedAt: 0,
          deadline: 10n ** 12n,
          nullifiers: inFlightNullifiers,
          commitments: [],
          notes: [CM],
          via: "relayer",
        },
      ]
    : [];
  const view = { time: 1, logs: [] };
  const sdk = {
    state: { pool: "0xpool", intents: [], legs: [], inFlight, sent: [] },
    options: { chainId: 11155111n, positions: [{ id: USDC }] },
    sync: async () => view,
    notes: () => held,
    spendable: () =>
      held.filter((n) => !n.spent && !inFlightNullifiers.includes(n.nf)),
  };
  return new SealAccountWallet(
    sdk as unknown as PositionWallet,
    {} as Provider,
  );
}

describe("notes with one commitment at several leaves", () => {
  it("drops the spent copy from the balance and keeps the others", async () => {
    const wallet = account([1]);
    await wallet.sync();
    expect(wallet.shares(USDC)).toBe(60n);
    expect(wallet.spendable).toHaveLength(2);
    expect(wallet.collectable).toHaveLength(2);
  });

  it("reserves only the copy an action in flight spends", async () => {
    const wallet = account([], [nf(2)]);
    await wallet.sync();
    expect(wallet.heldShares(USDC)).toBe(30n);
    expect(wallet.shares(USDC)).toBe(90n);
    expect(wallet.collectable).toHaveLength(2);
  });
});

describe("open orders over notes with one commitment", () => {
  it("name only the copy they sell", async () => {
    const wallet = account([]);
    await wallet.sync();
    expect(new Set(wallet.spendable.map((n) => n.nf)).size).toBe(3);
  });
});
