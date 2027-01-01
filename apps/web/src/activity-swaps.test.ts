import { describe, expect, it } from "vitest";
import { formatUnits } from "ethers";
import {
  activityDetail,
  activitySwap,
  ownIndex,
  type PoolEventKeys,
  type DetailFormat,
  type OwnIntent,
  type OwnRecords,
} from "./activity-detail";
import { listedAsOrder, summaryRow, swapRate, swapRow } from "./activity-swaps";
import type { Activity } from "./types";

const DAI = `0x${"d1".repeat(20)}`;
const USDC = `0x${"c1".repeat(20)}`;
const WETH = `0x${"e1".repeat(20)}`;
const INTENTS = `0x${"a1".repeat(20)}`;
const positions: Record<string, { symbol: string; decimals: number }> = {
  [DAI]: { symbol: "DAI", decimals: 18 },
  [USDC]: { symbol: "USDC", decimals: 6 },
  [WETH]: { symbol: "WETH", decimals: 18 },
};
const of = (id: string) => positions[id.toLowerCase()];
const units = (value: bigint, decimals: number) =>
  Number(formatUnits(value, decimals)).toLocaleString("en-US", {
    maximumFractionDigits: 6,
  });
const NOW = Date.UTC(2026, 10, 28, 12);
const format: DetailFormat = {
  // Shares carry six more decimals than their tokens, at one to one here.
  shares: (id, shares) =>
    of(id) && `${units(shares, of(id).decimals + 6)} ${of(id).symbol}`,
  assets: (id, assets) =>
    of(id) && `${units(assets, of(id).decimals)} ${of(id).symbol}`,
  token: (id) => of(id) && { ...of(id) },
  shareUnits: (id, shares) => (of(id) ? shares / 10n ** 6n : undefined),
  position: (id) => of(id)?.symbol,
  mode: () => "idle",
  date: (ms) => new Date(ms).toISOString().slice(0, 16),
  intents: INTENTS.toLowerCase(),
  now: NOW,
};
const empty: OwnRecords = {
  activity: [],
  intents: [],
  legs: [],
  inFlight: [],
  payments: [],
  transfers: [],
  checkpoints: [],
  credits: [],
};
const hint = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const tx = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const placed = BigInt(Math.floor((NOW - 26 * 3_600_000) / 1000));

/** A market swap selling 3,000 DAI for USDC, at least 2,985; a limit order when the amounts match. */
const order = (
  fields: Partial<Omit<OwnIntent, "terms">> & {
    terms?: Partial<OwnIntent["terms"]>;
  } = {},
): OwnIntent => ({
  id: "0xorder",
  status: "open",
  ...fields,
  terms: {
    sellPosition: DAI,
    sellShares: 3000n * 10n ** 24n,
    buyPosition: USDC,
    startAmount: 3001_000000n,
    endAmount: 2985_000000n,
    auctionStart: placed,
    expiresAt: placed + 300n,
    recoveryHash: hint(77),
    ...fields.terms,
  },
});
/** The adapter's fill of `order`: 3,000 DAI paid, 2,998.71 USDC credited. */
const FILL = {
  transactionHash: tx(0xf1),
  block: 100,
  sellAmount: 3000n * 10n ** 18n,
  credit: 2998_710000n,
};
const record = (fields: Partial<Activity> = {}): Activity => ({
  id: "record-1",
  kind: "swap",
  token: "DAI",
  amount: (3000n * 10n ** 18n).toString(),
  detail: "3,000 DAI",
  timestamp: Number(placed) * 1000 + 25_000,
  txHash: "",
  ...fields,
});

function context(
  records: Partial<OwnRecords>,
  keys = new Map(),
  extra: { ordersRead?: boolean } = {},
) {
  const all = { ...empty, ...records };
  return { records: all, index: ownIndex(all), keys, format, ...extra };
}
const swapOf = (
  records: Partial<OwnRecords>,
  source: { activity: Activity } | { intent: OwnIntent },
  keys?: Map<string, PoolEventKeys>,
  extra?: Parameters<typeof context>[2],
) => activitySwap(source, context(records, keys, extra));
const sides = (swap: ReturnType<typeof swapOf>) => swapRow(swap!).swap;

describe("a swap's row: what it sold and bought", () => {
  it("a market swap, filled: both sides from the adapter's fill, with their tokens", () => {
    const filled = order({ status: "filled", fill: FILL });
    const swap = swapOf({ intents: [filled] }, { intent: filled });
    expect(swapRow(swap!)).toEqual({
      title: "Swap",
      status: "Filled",
      settled: true,
      asset: "DAI",
      swap: {
        sold: { symbol: "DAI", text: "3,000 DAI" },
        bought: { symbol: "USDC", text: "2,998.71 USDC", state: "received" },
      },
    });
    expect(swap?.rate).toBe("1 DAI = 0.9996 USDC");
    expect(swap?.transaction).toBe(FILL.transactionHash);
  });

  it("a market swap's own record makes it one: it is listed as its order, and keeps the amount as confirmed", () => {
    const filled = order({
      status: "filled",
      fill: FILL,
      // The quote was at or under the floor: the same amounts as a limit order.
      terms: { startAmount: 2985_000000n },
    });
    const own = record({ intent: "0xORDER", detail: "3,000.0 DAI" });
    // The record and the order are the same swap, whichever is read.
    for (const source of [{ intent: filled }, { activity: own }]) {
      const swap = swapOf({ intents: [filled], activity: [own] }, source);
      expect(swap?.route).toBe("market");
      expect(swap?.status.label).toBe("Filled");
      expect(sides(swap).bought.text).toBe("2,998.71 USDC");
    }
    expect(listedAsOrder(own, [filled])).toBe(true);
    // Without the order among the account's, it is a row of its own.
    expect(listedAsOrder(own, [])).toBe(false);
  });

  it("a limit order, filled: what it bought from the fill's pool logs when the adapter's event isn't held", () => {
    const limit = order({
      status: "filled",
      terms: { startAmount: 2990_000000n, endAmount: 2990_000000n },
    });
    // The fill: the pool pays the intents contract the sale, the adapter credits under the hint.
    const keys = new Map<string, PoolEventKeys>([
      [
        tx(0xf2),
        {
          tx: tx(0xf2),
          batched: false,
          hints: [hint(77)],
          commitments: ["71", "72"],
          nullifiers: ["70"],
          deposits: [{ asset: USDC, assets: 2991_500000n, hint: hint(77) }],
          withdrawals: [
            {
              asset: DAI,
              recipient: INTENTS,
              assets: 3000n * 10n ** 18n,
              fee: 0n,
            },
          ],
        },
      ],
    ]);
    const swap = swapOf({ intents: [limit] }, { intent: limit }, keys);
    expect(swapRow(swap!)).toMatchObject({
      title: "Limit order",
      status: "Filled",
      swap: {
        sold: { symbol: "DAI", text: "3,000 DAI" },
        bought: { symbol: "USDC", text: "2,991.5 USDC", state: "received" },
      },
    });
    expect(swap?.transaction).toBe(tx(0xf2));
  });

  it("a private-quote trade: what its leg sold and what the counterparty's leg paid it", () => {
    const leg = {
      role: "taker" as const,
      pays: 82n,
      // 0.1512 WETH in shares: six more decimals than the token.
      receives: { position: WETH, shares: 1512n * 10n ** 20n, commitment: 92n },
      sold: { position: USDC, shares: 500n * 10n ** 12n },
    };
    const hash = tx(0xa3);
    const keys = new Map<string, PoolEventKeys>([
      [
        hash,
        {
          tx: hash,
          batched: false,
          hints: [hint(5)],
          commitments: ["82", "81"],
          nullifiers: ["80"],
          deposits: [],
          withdrawals: [],
        },
      ],
    ]);
    // A maker's leg proved without a saved record: both sides from the leg alone.
    const fromLeg = activityDetail(
      {
        event: { id: hash, kind: "action", time: NOW, mine: true },
        keys: keys.get(hash),
      },
      context({ legs: [leg] }, keys),
    );
    expect(fromLeg?.title).toBe("Private quote");
    expect(
      Object.fromEntries(fromLeg!.rows.map((row) => [row.label, row.value])),
    ).toMatchObject({ Sold: "500 USDC", Received: "0.1512 WETH" });
    // With the record saved when it settled: the amount as confirmed, and what the leg bought.
    const own = record({
      id: hash,
      txHash: hash,
      token: "USDC",
      amount: "500000000",
      detail: "500 USDC",
      swapRoute: "rfq",
      received: "0.1512 WETH",
    });
    const swap = swapOf(
      { activity: [own], legs: [leg] },
      { activity: own },
      keys,
    );
    expect(swapRow(swap!)).toMatchObject({
      title: "Private quote",
      status: "Complete",
      swap: {
        sold: { symbol: "USDC", text: "500 USDC" },
        bought: { symbol: "WETH", text: "0.1512 WETH", state: "received" },
      },
    });
    expect(swap?.rate).toBe("1 USDC = 0.0003024 WETH");
    // The record alone, when the pool logs that name the leg aren't held.
    expect(
      sides(swapOf({ activity: [own] }, { activity: own })).bought,
    ).toEqual({ symbol: "WETH", text: "0.1512 WETH", state: "received" });
  });

  it("a trade's record that names its leg reads the leg with no pool logs; an amount with no rate here reads '—', never shares", () => {
    const leg = {
      tradeHash: tx(0x7e),
      role: "taker" as const,
      pays: 82n,
      receives: { position: WETH, shares: 1512n * 10n ** 20n, commitment: 92n },
      sold: { position: USDC, shares: 500n * 10n ** 12n },
    };
    // Saved without what it sold: the leg says.
    const own = record({
      id: tx(0xa4),
      txHash: tx(0xa4),
      token: "USDC",
      detail: undefined,
      swapRoute: "rfq",
      trade: tx(0x7e).toUpperCase().replace("0X", "0x"),
    });
    expect(
      sides(swapOf({ activity: [own], legs: [leg] }, { activity: own })),
    ).toEqual({
      sold: { symbol: "USDC", text: "500 USDC" },
      bought: { symbol: "WETH", text: "0.1512 WETH", state: "received" },
    });
    // An earning (Aave) position this device has no rate for: its shares as the vault counts
    // them would mean nothing to the person, so the amount is left out.
    const noRate: DetailFormat = {
      ...format,
      shares: (id, shares) =>
        id === USDC
          ? `${units(shares, 12)} USDC shares`
          : format.shares(id, shares, "nearest"),
      shareUnits: (id, shares) =>
        id === USDC ? undefined : format.shareUnits!(id, shares),
    };
    const unknown = activitySwap(
      { activity: own },
      { ...context({ activity: [own], legs: [leg] }), format: noRate },
    );
    expect(swapRow(unknown!).swap.sold).toEqual({
      symbol: "USDC",
      text: undefined,
    });
    expect(JSON.stringify(swapRow(unknown!))).not.toMatch(/shares/);
  });

  it("an open order: its floor, marked as the minimum, never a guess at the fill", () => {
    const open = order({ terms: { expiresAt: BigInt(NOW / 1000 + 600) } });
    const swap = swapOf({ intents: [open] }, { intent: open });
    expect(swapRow(swap!)).toMatchObject({
      status: "Sent to solvers",
      settled: false,
      swap: {
        sold: { text: "3,000 DAI" },
        bought: { symbol: "USDC", text: "2,985 USDC", state: "minimum" },
      },
    });
    expect(swap?.rate).toBe(undefined);
    // A swap confirmed a moment ago whose order isn't read yet: awaiting its fill.
    const sent = record({
      intent: "0xnew",
      swapTo: "USDC",
      timestamp: NOW - 20_000,
    });
    expect(swapRow(swapOf({}, { activity: sent })!)).toMatchObject({
      status: "Sent to solvers",
      swap: { bought: { symbol: "USDC", state: "awaiting" } },
    });
    // Older, while the account is still reading its orders: syncing, nothing claimed.
    const older = { ...sent, timestamp: NOW - 3_600_000 };
    expect(swapRow(swapOf({}, { activity: older })!)).toMatchObject({
      status: "Syncing",
      swap: { bought: { symbol: "USDC", state: "unknown" } },
    });
  });

  it("an older record that never saved what it bought: '—', never a figure", () => {
    // A market swap's record from before records named their order or bought token.
    const legacy = record();
    const swap = swapOf({}, { activity: legacy }, undefined, {
      ordersRead: true,
    });
    expect(swapRow(swap!)).toMatchObject({
      title: "Swap",
      status: "Unknown",
      settled: false,
      swap: {
        sold: { symbol: "DAI", text: "3,000 DAI" },
        bought: { state: "unknown" },
      },
    });
    expect(swapRow(swap!).swap.bought.text).toBe(undefined);
    expect(swapRow(swap!).swap.bought.symbol).toBe(undefined);
    const detail = activityDetail(
      { activity: legacy },
      context({}, undefined, { ordersRead: true }),
    );
    expect(detail?.rows.find((row) => row.label === "Received")).toEqual({
      label: "Received",
      value: "—",
      token: undefined,
      place: "lead",
    });
    // A private-quote trade's record from before it kept what it received.
    const trade = record({ txHash: tx(0xb1), swapRoute: "rfq" });
    expect(sides(swapOf({}, { activity: trade })).bought).toEqual({
      symbol: undefined,
      text: undefined,
      state: "unknown",
    });
    // The inputs were spent, but a different order might have spent them.
    const filled = order({ status: "filled" });
    const unknown = swapOf({ intents: [filled] }, { intent: filled });
    expect(sides(unknown).bought).toEqual({
      symbol: "USDC",
      text: undefined,
      state: "unknown",
    });
    expect(unknown?.status.label).toBe("Fill unverified");
    expect(swapRow(unknown!).settled).toBe(false);
    expect(unknown?.status.summary).toMatch(/no matching swap credit/);
  });

  it("never assigns an unidentified activity to a nearby order", () => {
    expect(listedAsOrder(record(), [order()])).toBe(false);
  });

  it("hides both amounts with the balance, never the tokens", () => {
    const filled = order({ status: "filled", fill: FILL });
    const row = swapRow(
      swapOf({ intents: [filled] }, { intent: filled })!,
      true,
    );
    expect(row.swap).toEqual({
      sold: { symbol: "DAI", text: "••••" },
      bought: { symbol: "USDC", text: "••••", state: "received" },
    });
  });

  it("the rate: what one sold token brought", () => {
    expect(
      swapRate(
        { symbol: "DAI", value: 3000 },
        { symbol: "USDC", value: 2998.71 },
      ),
    ).toBe("1 DAI = 0.9996 USDC");
    expect(
      swapRate(
        { symbol: "WETH", value: 0.5 },
        { symbol: "USDC", value: 1510.733 },
      ),
    ).toBe("1 WETH = 3,021.47 USDC");
    expect(swapRate({ symbol: "DAI", value: 3000 }, { symbol: "USDC" })).toBe(
      undefined,
    );
  });
});

describe("a swap's detail: where it stands, as its row says", () => {
  const status = (intent: OwnIntent) => {
    const ctx = context({ intents: [intent] });
    const detail = activityDetail({ intent }, ctx);
    // The row reads the same status.
    expect(swapRow(activitySwap({ intent }, ctx)!).status).toBe(
      detail?.status.label,
    );
    return detail;
  };

  it("filled: Filled, with Sold, Received, the rate, the route and the fill", () => {
    const detail = status(order({ status: "filled", fill: FILL }));
    expect(detail).toMatchObject({
      title: "Swap",
      status: { label: "Filled", tone: "done" },
      transactions: [{ label: "Fill", hash: FILL.transactionHash }],
    });
    expect(detail?.rows).toEqual([
      {
        label: "Sold",
        value: "3,000 DAI",
        amount: "nearest",
        token: "DAI",
        place: "lead",
      },
      {
        label: "Received",
        value: "2,998.71 USDC",
        amount: "nearest",
        token: "USDC",
        place: "lead",
      },
      { label: "Effective rate", value: "1 DAI = 0.9996 USDC" },
      { label: "Route", value: "Market", place: "meta" },
    ]);
  });

  it("open: Sent to solvers for a swap, Open for a limit order, with the floor and expiry", () => {
    const expiresAt = BigInt(NOW / 1000 + 600);
    const swap = status(order({ terms: { expiresAt } }));
    expect(swap?.status).toEqual({ label: "Sent to solvers", tone: "pending" });
    expect(swap?.rows.map((row) => row.label)).toEqual([
      "Sell",
      "Receive at least",
      "Route",
      "Expires",
    ]);
    const limit = status(
      order({ terms: { expiresAt, startAmount: 2985_000000n } }),
    );
    expect(limit?.title).toBe("Limit order");
    expect(limit?.status).toEqual({ label: "Open", tone: "pending" });
  });

  it("expired: past its expiry at once, before a sync, and nothing was sold", () => {
    const detail = status(order());
    expect(detail?.status).toEqual({ label: "Expired", tone: "ended" });
    expect(detail?.summary).toMatch(/Nothing was sold/);
    expect(detail?.rows.find((row) => row.label === "Sold")).toBe(undefined);
    expect(detail?.rows.find((row) => row.label === "Expiry")).toBeTruthy();
  });

  it("cancelled: Cancelled, and nothing was sold", () => {
    const detail = status(order({ status: "cancelled" }));
    expect(detail?.status).toEqual({ label: "Cancelled", tone: "ended" });
    expect(detail?.summary).toMatch(/Nothing was sold/);
  });

  it("a market swap's record reads its order: never 'Sent to solvers' once the order filled", () => {
    const filled = order({ status: "filled", fill: FILL });
    const own = record({ intent: filled.id });
    const detail = activityDetail(
      { activity: own },
      context({ intents: [filled], activity: [own] }),
    );
    expect(detail?.status).toEqual({ label: "Filled", tone: "done" });
    expect(detail?.rows.find((row) => row.label === "Received")?.value).toBe(
      "2,998.71 USDC",
    );
  });
});

describe("a row in a summary: stablecoins to the cent", () => {
  it("cuts both sides of a swap and keeps what it bought as received or a minimum", () => {
    const row = {
      id: "0xORDER",
      title: "Limit order",
      swap: {
        sold: { symbol: "USDT", text: "300.022558 USDT" },
        bought: {
          symbol: "USDC",
          text: "299.757198 USDC",
          state: "minimum" as const,
        },
      },
    };
    expect(summaryRow(row)).toEqual({
      ...row,
      swap: {
        sold: { symbol: "USDT", text: "300.02 USDT" },
        bought: { symbol: "USDC", text: "299.75 USDC", state: "minimum" },
      },
    });
  });

  it("leaves a side no record holds, a hidden amount and any other token as they are", () => {
    const awaiting = {
      swap: {
        sold: { symbol: "WETH", text: "0.151234 WETH" },
        bought: { symbol: "USDC", text: undefined, state: "awaiting" as const },
      },
    };
    expect(summaryRow(awaiting)).toEqual(awaiting);
    expect(summaryRow({ amount: "••••", asset: "USDC" })).toEqual({
      amount: "••••",
      asset: "USDC",
    });
    expect(summaryRow({ amount: "1.000009 WBTC" }).amount).toBe(
      "1.000009 WBTC",
    );
    expect(summaryRow({ amount: "1,000.5 USDC" }).amount).toBe("1,000.50 USDC");
  });
});
