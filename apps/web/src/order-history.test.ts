import { describe, expect, it } from "vitest";
import type { IntentTerms } from "@seal-pool/sdk/stark";
import type { OwnLeg } from "./activity-detail";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { OrdersPanel } from "./components/trade/OrdersPanel";
import {
  FROM_AAVE,
  TO_AAVE,
  UNREAD_ENDED,
  mergeOrders,
  orderHistoryRows,
  savedOrders,
  type ListedOrder,
  type OrderFormat,
  type OrderPosition,
} from "./order-history";
import type { Activity } from "./types";

const USDC_AAVE = `0x${"a1".repeat(20)}`;
const USDT_AAVE = `0x${"a2".repeat(20)}`;
const DAI_IDLE = `0x${"d1".repeat(20)}`;
const positions: OrderPosition[] = [
  { id: USDC_AAVE, symbol: "USDC", decimals: 6, mode: "aave" },
  { id: USDT_AAVE, symbol: "USDT", decimals: 6, mode: "aave" },
  { id: DAI_IDLE, symbol: "DAI", decimals: 18, mode: "idle" },
];
const NOW = Date.UTC(2026, 10, 28, 12);
const seconds = (ms: number) => BigInt(Math.floor(ms / 1000));
/** This account holds USDC · Aave at 1.002 USDC a share unit; it holds no USDT · Aave. */
const format: OrderFormat = {
  position: (id) => positions.find((p) => p.id === id.toLowerCase()),
  shareUnits: (id, shares) =>
    id.toLowerCase() === USDC_AAVE
      ? (shares * 1002n) / 10n ** 9n
      : id.toLowerCase() === DAI_IDLE
        ? shares / 10n ** 6n
        : undefined,
  now: NOW,
};

const terms = (n: number, fields: Partial<IntentTerms> = {}): IntentTerms => ({
  nonce: `0x${n.toString(16).padStart(64, "0")}`,
  sellPosition: USDC_AAVE,
  // 499.87 USDC in shares: six more decimals than the token.
  sellShares: 499_870000n * 10n ** 6n,
  buyPosition: USDT_AAVE,
  startAmount: 497_000000n,
  endAmount: 496_000000n,
  auctionStart: seconds(NOW - 3_600_000 * n),
  auctionEnd: seconds(NOW - 3_600_000 * n) + 60n,
  expiresAt: seconds(NOW - 3_600_000 * n) + 300n,
  receivePrecommitment: `0x${n.toString(16).padStart(64, "0")}`,

  ...fields,
});
type SavedOrder = NonNullable<Parameters<typeof savedOrders>[0]>[number];
const record = (
  n: number,
  fields: Partial<SavedOrder> = {},
  termFields: Partial<IntentTerms> = {},
): SavedOrder => {
  const t = terms(n, termFields);
  return {
    id: `0x${n.toString(16).padStart(64, "0")}`,
    terms: t,
    notes: [],
    intent: { terms: t },
    ...fields,
  };
};
const fill = (n: number) => ({
  transactionHash: `0x${(0xf00 + n).toString(16).padStart(64, "0")}`,
  block: 100 + n,
  sellAmount: 500_870000n,
  credit: 496_448700n,
  fee: 0n,
  shares: 496_448700n * 10n ** 6n,
  commitment: 7n,
});

const TRADE = `0x${"7e".repeat(32)}`;
const leg: OwnLeg = {
  tradeHash: TRADE,
  role: "taker",
  pays: 11n,
  receives: {
    position: USDT_AAVE,
    shares: 1n,
    commitment: 12n,
  },
  sold: { position: USDC_AAVE, shares: 250_000000n * 10n ** 6n },
};
const rfq = (fields: Partial<Activity> = {}): Activity => ({
  id: `0x${"5e".repeat(32)}`,
  kind: "swap",
  token: "USDC",
  amount: "250000000",
  detail: "250 USDC",
  timestamp: NOW - 600_000,
  txHash: `0x${"5e".repeat(32)}`,
  swapTo: "USDT",
  swapRoute: "rfq",
  received: "249.8 USDT",
  ...fields,
});
const text = (rows: ReturnType<typeof orderHistoryRows>) =>
  rows.map((row) =>
    [row.type, row.sell, row.sellNote?.label, row.receive, row.status].join(
      " | ",
    ),
  );

describe("orders from the account file", () => {
  it("reads each saved order's end, and the rest as open until read", () => {
    const rows = savedOrders([
      record(1, { closed: { status: "filled", fill: fill(1) } }),
      record(2, { closed: { status: "cancelled" } }),
      record(3, {}, { expiresAt: seconds(NOW + 600_000) }),
      record(4, { intent: undefined }),
    ]);
    expect(rows.map((row) => [row.status, row.unread ?? false])).toEqual([
      ["filled", false],
      ["cancelled", false],
      ["open", true],
      ["prepared", false],
    ]);
    expect(rows[0].fill).toEqual(fill(1));
    expect(savedOrders(undefined)).toEqual([]);
  });

  it("lists the history from the vault alone: orders with their saved ends, and private-quote trades", () => {
    // What an account file holds, with nothing read: no provider, no relayer, no logs.
    const state = {
      intents: [
        record(1, { closed: { status: "filled", fill: fill(1) } }),
        record(2, { closed: { status: "expired" } }),
        // Past its expiry and never read: it may have filled first.
        record(3),
        record(4, {}, { expiresAt: seconds(NOW + 600_000) }),
      ],
      rfqLegs: [leg],
    };
    const rows = orderHistoryRows(
      savedOrders(state.intents),
      [rfq({ trade: TRADE })],
      state.rfqLegs ?? [],
      format,
    );
    expect(rows.filter((row) => row.open).map((row) => row.id)).toEqual([
      record(4).id,
    ]);
    expect(text(rows.filter((row) => !row.open))).toEqual([
      "Market | 500.87 USDC | from Aave | 496.4487 USDT | Filled",
      "Market | 500.87 USDC | from Aave | 496 USDT | Expired",
      `Market | 500.87 USDC | from Aave | 496 USDT | ${UNREAD_ENDED}`,
      "Private quote | 250 USDC | from Aave | 249.8 USDT | Filled",
    ]);
  });
});

describe("a private-quote trade's row", () => {
  it("pairs its record with the leg it names: what it sold and bought, filled, at its price", () => {
    const [row] = orderHistoryRows([], [rfq({ trade: TRADE })], [leg], format);
    expect(row).toMatchObject({
      id: rfq().id,
      open: false,
      time: NOW - 600_000,
      type: "Private quote",
      sell: "250 USDC",
      sellNote: FROM_AAVE,
      // The leg's bought shares have no rate here: the record's amount stands.
      receive: "249.8 USDT",
      receiveNote: TO_AAVE,
      price: "0.9992 USDT",
      status: "Filled",
      tone: "done",
    });
  });

  it("an older record that names no leg: its own amounts, and no balance named", () => {
    const [row] = orderHistoryRows([], [rfq()], [leg], format);
    expect(row).toMatchObject({
      sell: "250 USDC",
      receive: "249.8 USDT",
      status: "Filled",
    });
    expect(row.sellNote).toBeUndefined();
    expect(row.receiveNote).toBeUndefined();
  });

  it("a side no record holds reads —", () => {
    const [row] = orderHistoryRows(
      [],
      [rfq({ detail: undefined, received: undefined })],
      [],
      format,
    );
    expect(row.sell).toBe("—");
    expect(row.receive).toBe("—");
    expect(row.sellTitle).toBeTruthy();
    expect(row.price).toBeUndefined();
  });

  it("only private-quote records are trades: a market swap's record is its order's row", () => {
    const market = rfq({
      id: "market",
      swapRoute: undefined,
      intent: record(1).id,
      detail: "500 USDC",
    });
    const rows = orderHistoryRows(
      savedOrders([record(1, { closed: { status: "cancelled" } })]),
      [market],
      [],
      format,
    );
    expect(rows.map((row) => row.id)).toEqual([record(1).id]);
  });
});

describe("merging a read into the saved orders", () => {
  const saved = savedOrders([
    record(1),
    record(2, { closed: { status: "filled", fill: fill(2) } }),
    record(3, {}, { expiresAt: seconds(NOW + 600_000) }),
  ]);
  it("one row per order: a read replaces its saved row, by id in any case", () => {
    const read: ListedOrder[] = [
      { ...record(1), status: "filled", fill: fill(1) },
      { ...record(3), id: record(3).id.toUpperCase(), status: "open" },
    ];
    const merged = mergeOrders(saved, read);
    expect(merged.map((row) => [row.id.toLowerCase(), row.status])).toEqual([
      [record(1).id, "filled"],
      [record(2).id, "filled"],
      [record(3).id, "open"],
    ]);
    expect(merged.some((row) => row.unread)).toBe(false);
    // Merged again with the same read: still one row each.
    expect(mergeOrders(savedOrders(merged), read)).toHaveLength(3);
  });

  it("an end saved since stands over an older read that hadn't seen it", () => {
    const read: ListedOrder[] = [{ ...record(2), status: "open" }];
    expect(mergeOrders(saved, read)[1].status).toBe("filled");
  });

  it("an order placed since the account opened is added once", () => {
    const placed: ListedOrder = { ...record(9), status: "open" };
    const merged = mergeOrders(saved, [placed]);
    expect(merged.map((row) => row.id)).toEqual([
      record(1).id,
      record(2).id,
      record(3).id,
      record(9).id,
    ]);
  });

  it("a background read changes rows in place: none appear twice, none vanish", () => {
    const before = orderHistoryRows(
      saved,
      [rfq({ trade: TRADE })],
      [leg],
      format,
    );
    const after = orderHistoryRows(
      mergeOrders(saved, [
        { ...record(1), status: "filled", fill: fill(1) },
        { ...record(2), status: "filled", fill: fill(2) },
        { ...record(3), status: "open" },
      ]),
      [rfq({ trade: TRADE })],
      [leg],
      format,
    );
    expect(after.map((row) => row.id)).toEqual(before.map((row) => row.id));
    expect(new Set(after.map((row) => row.id)).size).toBe(after.length);
    expect(before[0].status).toBe(UNREAD_ENDED);
    expect(after[0].status).toBe("Filled");
  });
});

describe("wording", () => {
  it("never says shares: Aave is named as the earning balance it came from or went to", () => {
    const rows = orderHistoryRows(
      savedOrders([
        record(1, { closed: { status: "filled", fill: fill(1) } }),
        // No rate for USDT · Aave on this device, and no record of the amount.
        record(
          2,
          { closed: { status: "cancelled" } },
          { sellPosition: USDT_AAVE },
        ),
        record(
          3,
          { closed: { status: "expired" } },
          {
            sellPosition: DAI_IDLE,
            sellShares: 3000n * 10n ** 24n,
            buyPosition: USDC_AAVE,
          },
        ),
      ]),
      [rfq({ trade: TRADE }), rfq({ id: "old" })],
      [leg],
      format,
    );
    // Everything a row shows: amounts, balance notes, their tooltips, price, status.
    const words = rows
      .flatMap((row) => [
        row.type,
        row.sell,
        row.sellNote?.label,
        row.sellNote?.title,
        row.sellTitle,
        row.receive,
        row.receiveNote?.label,
        row.receiveNote?.title,
        row.price,
        row.status,
      ])
      .join(" ");
    expect(words).not.toMatch(/shares/i);
    expect(rows[0]).toMatchObject({
      sell: "500.87 USDC",
      sellNote: {
        label: "from Aave",
        title: "Sold from your Aave earning balance",
      },
      receiveNote: { label: "to Aave" },
    });
    // Unknown, not a share count.
    expect(rows[1].sell).toBe("—");
    expect(rows[1].sellTitle).toBe(
      "Its amount in USDT isn’t known on this device yet.",
    );
    // The idle balance isn't named.
    expect(rows[2]).toMatchObject({
      sell: "3,000.00 DAI",
      receiveNote: TO_AAVE,
    });
    expect(rows[2].sellNote).toBeUndefined();
  });

  it("a market swap's own record gives what it sold when no rate is known here", () => {
    const [row] = orderHistoryRows(
      savedOrders([
        record(
          1,
          { closed: { status: "expired" } },
          { sellPosition: USDT_AAVE },
        ),
      ]),
      [
        {
          id: "swap",
          kind: "swap",
          token: "USDT",
          amount: "500000000",
          detail: "500 USDT",
          timestamp: NOW,
          txHash: "",
          intent: record(1).id.toUpperCase(),
        },
      ],
      [],
      format,
    );
    expect(row.sell).toBe("500 USDT");
    expect(row.sellTitle).toBeUndefined();
  });

  it("the panel shows the note beside the amount, with what it means", () => {
    const [row] = orderHistoryRows(
      savedOrders([record(1, { closed: { status: "filled", fill: fill(1) } })]),
      [],
      [],
      format,
    );
    // The open tab is the one shown at first: the same cells as the history's.
    const history = renderToStaticMarkup(
      createElement(OrdersPanel, { open: [row], history: [] }),
    );
    expect(history).toContain("500.87 USDC");
    expect(history).toContain('title="Sold from your Aave earning balance"');
    expect(history).toContain(
      '500.87 USDC<span class="order-balance" title="Sold from your Aave earning balance"> · from Aave',
    );
    expect(history).not.toMatch(/shares/i);
  });
});
