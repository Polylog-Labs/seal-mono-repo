import { describe, expect, it } from "vitest";
import { toBeHex, type Provider } from "ethers";
import {
  InsufficientSharesError,
  type PositionWallet,
} from "@seal-pool/sdk/stark";
import { orderNotes, splitFeeHold, splitsFirst } from "./order-notes";
import { errorText } from "./errors";
import { SealAccountWallet } from "./seal-account";
import { FundsTooLowError } from "./seal-errors";

const USDC = "0x" + "11".padStart(64, "0");
// Equal-amount deposits to one deposit address: one commitment at three leaves.
const CM = "0x" + "ab".padStart(64, "0");
const nf = (index: number) => "0x" + index.toString(16).padStart(64, "0");

function account(
  spent: number[],
  inFlightNullifiers: string[] = [],
  provider = {} as Provider,
  clock = { time: 1 },
) {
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
  const legs: PositionWallet["state"]["legs"] = [];
  const view = {
    get time() {
      return clock.time;
    },
    logs: [],
    committedRoot: () => true,
  };
  const sdk = {
    state: {
      pool: "0x" + "22".repeat(20),
      intents: [],
      legs,
      inFlight,
      sent: [],
    },
    options: { chainId: 11155111n, positions: [{ id: USDC }] },
    sync: async () => view,
    notes: () => held,
    // As the SDK's for payments made out to this account, as these are.
    maySettle: (n: { kind: string }) => n.kind === "claimable",
    spendable: () =>
      held.filter(
        (n) =>
          !n.spent &&
          !inFlightNullifiers.includes(n.nf) &&
          !legs.some(
            (l) => l.deadline >= view.time && l.nullifiers.includes(n.nf),
          ),
      ),
    // A batched payment of 25 over one 30-share note: its change is 5.
    inFlightFunds: () =>
      inFlightNullifiers.length
        ? [
            {
              id: "0x01",
              operation: "transfer",
              position: USDC,
              spends: 30n,
              change: 5n,
              batch: true,
            },
          ]
        : [],
    transfer: async () => {
      throw new InsufficientSharesError(60n, 70n, USDC);
    },
  };
  return new SealAccountWallet(sdk as unknown as PositionWallet, provider);
}

describe("notes with one commitment at several leaves", () => {
  it("drops the spent copy from the balance and keeps the others", async () => {
    const wallet = account([1]);
    await wallet.sync();
    expect(wallet.shares(USDC)).toBe(60n);
    expect(wallet.spendable).toHaveLength(2);
    expect(wallet.collectable).toHaveLength(2);
  });

  it("leaves out only the copy an action in flight spends: it is on its way out", async () => {
    const wallet = account([], [nf(2)]);
    await wallet.sync();
    expect(wallet.heldShares(USDC)).toBe(0n);
    expect(wallet.shares(USDC)).toBe(60n);
    expect(wallet.collectable).toHaveLength(2);
    expect(wallet.inFlightFunds).toMatchObject([
      { position: USDC, spends: 30n, change: 5n, batch: true },
    ]);
  });
});

describe("orders after a private quote", () => {
  const leg = (deadline: number) => ({
    tradeHash: nf(11),
    deadline,
    nullifiers: [nf(1)],
    receives: nf(12),
  });

  it("keeps the leg reserved through its deadline and reviews a split after expiry", async () => {
    const clock = { time: 1 };
    const wallet = account([], [], undefined, clock);
    wallet.sdk.state.legs.push(leg(1));
    await wallet.sync();
    expect(wallet.heldShares(USDC)).toBe(30n);
    expect(wallet.freeNotes(USDC).map((n) => n.index)).toEqual([0, 2]);
    expect(wallet.rfqExposedNotes(USDC).size).toBe(0);

    clock.time = 2;
    await wallet.sync();
    expect(wallet.heldShares(USDC)).toBe(0n);
    const free = wallet.freeNotes(USDC);
    expect(free).toHaveLength(3);
    const exposed = wallet.rfqExposedNotes(USDC);
    expect(exposed).toEqual(new Set([BigInt(CM)]));
    expect(wallet.rfqExposedNotes(nf(13)).size).toBe(0);
    const plan = orderNotes(free, 30n, exposed);
    expect(plan).toEqual({ held: 30n, resplit: true });
    expect(splitsFirst(free, 30n, exposed, true)).toBe(true);
    expect(splitsFirst(free, 30n, exposed, false)).toBe(true);
    expect(splitFeeHold(free, plan!, 30n, 1n)).toBeUndefined();
    expect(splitFeeHold(free, plan!, 30n, 31n)).toBe("fee");
  });

  it("ignores a spent or in-flight copy when another leaf has the same commitment", async () => {
    for (const wallet of [account([1]), account([], [nf(1)])]) {
      wallet.sdk.state.legs.push(leg(0));
      await wallet.sync();
      const exposed = wallet.rfqExposedNotes(USDC);
      expect(exposed.size).toBe(0);
      expect(orderNotes(wallet.freeNotes(USDC), 60n, exposed)).toEqual({
        held: 60n,
        leaves: [BigInt(CM), BigInt(CM)],
      });
    }
  });
});

describe("a direct payment this account sent", () => {
  const PAID = "0x" + "cd".padStart(64, "0");
  async function delivery(
    record?: {
      state: string;
      route?: "batch";
      released?: true;
    },
    inPool = false,
  ) {
    const sdk = {
      state: {
        pool: "0x" + "22".repeat(20),
        intents: [],
        legs: [],
        inFlight: record
          ? [
              {
                ...record,
                deadline: 10n ** 12n,
                commitments: [PAID],
                nullifiers: [],
                notes: [],
              },
            ]
          : [],
        sent: [{ kind: "direct", position: USDC, shares: "5", cm: PAID }],
      },
      options: { chainId: 11155111n, positions: [{ id: USDC }] },
      sync: async () => ({
        time: 1,
        logs: [],
        indexOf: (cm: string) => (inPool && cm === PAID ? 3 : undefined),
      }),
      notes: () => [],
      spendable: () => [],
      inFlightFunds: () => [],
      paymentFile: () => ({}),
    };
    const wallet = new SealAccountWallet(
      sdk as unknown as PositionWallet,
      {} as Provider,
    );
    await wallet.sync();
    return wallet.directs[0].delivery;
  }

  it("is final only once its output is in the pool", async () => {
    expect(await delivery({ state: "submitted", route: "batch" })).toBe(
      "batch",
    );
    expect(await delivery({ state: "submitted" })).toBe("sending");
    expect(await delivery({ state: "submitted", route: "batch" }, true)).toBe(
      "final",
    );
    // Its record is dropped 30 days after it settled.
    expect(await delivery(undefined, true)).toBe("final");
  });

  it("is not sent when its batch dropped it or its deadline passed", async () => {
    expect(
      await delivery({ state: "submitted", route: "batch", released: true }),
    ).toBe("unsent");
    expect(await delivery({ state: "expired", route: "batch" })).toBe("unsent");
    expect(await delivery()).toBe("unsent");
  });
});

describe("an action that needs more than is free now", () => {
  // An idle position: its totals are its share count, one share per unit.
  const provider = {
    getBlockNumber: async () => 1,
    call: async () => toBeHex(1_000n, 32),
  } as unknown as Provider;

  it("says so in the token, with what the batched payment holds, never in shares", async () => {
    const wallet = account([], [nf(2)], provider);
    Object.assign(wallet.options.positions[0], { symbol: "USDC", decimals: 0 });
    await wallet.sync();
    const failure = await wallet
      .transfer(undefined, USDC, 70n, "0xrecipient")
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(FundsTooLowError);
    expect(errorText(failure)).toBe(
      "30 USDC is held by a payment waiting in a batch. " +
        "Its change, 5 USDC, returns when the batch settles. " +
        "You can spend up to 60 USDC now.",
    );
  });

  it("without actions in flight, what it needs and what is free", async () => {
    const wallet = account([], [], provider);
    Object.assign(wallet.options.positions[0], { symbol: "USDC", decimals: 0 });
    await wallet.sync();
    const failure = await wallet
      .transfer(undefined, USDC, 70n, "0xrecipient")
      .catch((error: unknown) => error);
    expect(errorText(failure)).toBe(
      "This needs 70 USDC; you can spend up to 90 USDC now.",
    );
  });

  it("an SDK count of shares is never shown as it is", () => {
    expect(errorText(new InsufficientSharesError(698n, 3000n))).toBe(
      "Your private balance in this position is too low for this amount.",
    );
  });
});

describe("open orders over notes with one commitment", () => {
  it("name only the copy they sell", async () => {
    const wallet = account([]);
    await wallet.sync();
    expect(new Set(wallet.spendable.map((n) => n.nf)).size).toBe(3);
  });
});

it("shows a payment discovered by an order refresh on Transfers", async () => {
  const wallet = account([]);
  const sdk = wallet.sdk;
  const first = await sdk.sync();
  const [payment] = sdk.notes(first);
  let reads = 0;
  sdk.sync = async () => {
    reads++;
    return first;
  };
  sdk.notes = () =>
    reads > 1 ? [{ ...payment, kind: "claimable", source: "received" }] : [];
  sdk.spendable = () => [];
  sdk.intents = async () => {
    await sdk.sync();
    return [];
  };
  sdk.intentsAt = () => [];

  await wallet.sync();
  expect(wallet.currentIntents()).toEqual([]);
  expect(reads).toBe(1);
  expect(wallet.claimable).toEqual([]);

  expect(await wallet.intents()).toEqual([]);
  expect(reads).toBe(2);
  expect(wallet.claimable.map((note) => note.cm)).toEqual([CM]);
});
