import { SEAL_POOL } from "@seal-pool/sdk/stark";
import { SEAL_ACTIVITY_TOPICS, sealPoolActivity } from "./seal-pool-activity";
import { describe, expect, it } from "vitest";
import { formatUnits, toBeHex, ZeroAddress, ZeroHash, type Log } from "ethers";
import {
  activityDetail,
  collectRowId,
  ownIndex,
  ownership,
  type DetailFormat,
  type OwnRecords,
  type PoolEventKeys,
} from "./activity-detail";
import type { PoolEvent } from "./shield-guidance";
import type { Activity } from "./types";

const POOL = `0x${"11".repeat(20)}`;
const USDC = `0x${"c1".repeat(32)}`;
const USDC_AAVE = `0x${"c2".repeat(32)}`;
const WETH = `0x${"e1".repeat(32)}`;
const INTENTS = `0x${"a1".repeat(20)}`;
const ETH_APP = `0x${"a3".repeat(20)}`;
const WALLET = `0x${"77".repeat(20)}`;
const STRANGER = `0x${"99".repeat(20)}`;
const tx = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const hint = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
let index = 0;
const log = (hash: string, name: string, args: unknown[]) =>
  ({
    ...SEAL_POOL.encodeEventLog(name, args),
    address: POOL,
    transactionHash: hash,
    blockNumber: 10,
    index: index++,
  }) as unknown as Log;
const action = (
  hash: string,
  nf: bigint,
  change: bigint,
  outputs: bigint[] = [],
  recovery = hint(9),
) => [
  log(hash, "Transact", [
    toBeHex(nf, 32),
    ZeroHash,
    toBeHex(outputs[0] ?? 0n, 32),
    toBeHex(change, 32),
    toBeHex(outputs[1] ?? 0n, 32),
    index,
    ZeroHash,
    recovery,
  ]),
];
const withdrawn = (hash: string, to: string, assets: bigint, fee = 0n) =>
  log(hash, "Payout", [USDC, assets, assets, to, ZeroAddress, fee]);
const deposited = (
  hash: string,
  by: string,
  asset: string,
  assets: bigint,
  cm: bigint,
  recovery: string,
) => [
  ...(by === INTENTS ? [withdrawn(hash, INTENTS, 100_000000n)] : []),
  log(hash, "Deposit", [
    asset,
    toBeHex(cm, 32),
    index,
    assets,
    assets,
    recovery,
  ]),
];
const CONVERT = "0x" + "ca".repeat(20);
const conversion = (hash: string, source: string, destination: string) => [
  log(hash, "Payout", [source, 1n, 2n, CONVERT, ZeroAddress, 0n]),
  log(hash, "Deposit", [destination, tx(300), index, 2n, 3n, hint(9)]),
];
const positions: Record<
  string,
  { symbol: string; decimals: number; mode: "idle" | "aave" }
> = {
  [USDC]: { symbol: "USDC", decimals: 6, mode: "idle" },
  [USDC_AAVE]: { symbol: "USDC", decimals: 6, mode: "aave" },
  [WETH]: { symbol: "WETH", decimals: 18, mode: "idle" },
};
const of = (id: string) => positions[id.toLowerCase()] ?? positions[id];
const units = (value: bigint, decimals: number) =>
  formatUnits(value, decimals).replace(/\.0$/, "");
const NOW = Date.UTC(2026, 10, 26, 12);
const format: DetailFormat = {
  // Shares carry six more decimals than their tokens, at one to one here.
  shares: (id, shares) =>
    of(id) && `${units(shares, of(id).decimals + 6)} ${of(id).symbol}`,
  assets: (id, assets) =>
    of(id) && `${units(assets, of(id).decimals)} ${of(id).symbol}`,
  token: (id) => of(id) && { symbol: of(id).symbol, decimals: of(id).decimals },
  shareUnits: (id, shares) => (of(id) ? shares / 10n ** 6n : undefined),
  position: (id) =>
    of(id) && `${of(id).symbol} · ${of(id).mode === "idle" ? "Idle" : "Aave"}`,
  mode: (id) => of(id)?.mode,
  date: (ms) => new Date(ms).toISOString().slice(0, 16),
  name: (address) =>
    address.toLowerCase() === WALLET ? "My wallet" : undefined,
  address: (n) => (n === 0 ? "Main address" : `Address ${n}`),
  intents: INTENTS.toLowerCase(),
  eth: ETH_APP.toLowerCase(),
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
const item = (
  fields: Partial<Activity> & Pick<Activity, "id" | "kind">,
): Activity => ({
  token: "USDC",
  amount: "25000000",
  timestamp: NOW - 60_000,
  txHash: "",
  detail: "25 USDC",
  ...fields,
});

/** The feed's events for `logs`, with their keys, as the Activity page reads them. */
function feed(logs: Log[], events: Pick<PoolEvent, "id" | "kind" | "mine">[]) {
  const decoded = sealPoolActivity(
    logs,
    {
      pool: POOL,
      chainId: 1,
      deploymentBlock: 0,
      intentAdapter: INTENTS,
      convertAdapter: CONVERT,
      positions: [],
    },
    () => NOW - 30_000,
  );
  const available = [...decoded.events].reverse();
  return events.map((event) => {
    const i = available.findIndex((row) => row.kind === event.kind);
    if (i < 0) throw new Error("Missing fixture event " + event.kind);
    const [row] = available.splice(i, 1);
    return {
      event: { ...event, time: row.time },
      keys: decoded.keys.get(row.id)!,
    };
  });
}
function detailOf(
  records: Partial<OwnRecords>,
  source:
    | { activity: Activity }
    | { intent: OwnRecords["intents"][number] }
    | { event: PoolEvent; keys?: PoolEventKeys },
  keys: Map<string, PoolEventKeys> = new Map(),
) {
  const all = { ...empty, ...records };
  return activityDetail(source, {
    records: all,
    index: ownIndex(all),
    keys,
    format,
  });
}
const keyMap = (rows: ReturnType<typeof feed>) =>
  new Map(rows.map((row) => [row.event.id, row.keys]));
const rowsOf = (detail: ReturnType<typeof detailOf>) =>
  Object.fromEntries(detail!.rows.map((row) => [row.label, row.value]));

describe("pool event keys", () => {
  it("keys a one-action transaction by all of its logs", () => {
    const hash = tx(1);
    const [row] = feed(
      [
        ...action(hash, 5n, 6n, [7n]),
        log(hash, "RootCommitted", [ZeroHash, 1n]),
      ],
      [{ id: hash, kind: "action" }],
    );
    expect(row.keys).toMatchObject({
      tx: hash,
      batched: false,
      commitments: ["7", "6"],
      nullifiers: ["5"],
      hints: [hint(9)],
    });
  });

  it("gives each action of a relayer batch only its own logs", () => {
    const hash = tx(2);
    const rows = feed(
      [
        ...deposited(hash, STRANGER, USDC, 10n, 50n, hint(50)),
        ...action(hash, 10n, 11n, [12n]),
        ...action(hash, 20n, 21n, [22n]),
        withdrawn(hash, STRANGER, 5_000000n),
        ...action(hash, 30n, 31n, [32n]),
      ],
      [
        { id: `${hash}:0`, kind: "deposit" },
        { id: `${hash}:1`, kind: "withdraw" },
        { id: `${hash}:2`, kind: "action" },
        { id: `${hash}:3`, kind: "action" },
      ],
    );
    expect(rows.map((row) => row.keys.nullifiers)).toEqual([
      [],
      ["20"],
      ["10"],
      ["30"],
    ]);
    expect(rows[0].keys.commitments).toEqual(["50"]);
    // The public deposit before the batch's first action is not part of it.
    expect(rows[2].keys.commitments).toEqual(["12", "11"]);
    expect(rows.every((row) => row.keys.batched)).toBe(true);
  });
});

describe("whose a pool event is", () => {
  const hash = tx(3);
  const logs = [
    ...action(hash, 40n, 41n, [42n]),
    ...action(hash, 60n, 61n, [62n]),
  ];
  const rows = feed(logs, [
    { id: `${hash}:0`, kind: "action" },
    { id: `${hash}:1`, kind: "action" },
  ]);

  it("knows nothing of someone else's private action", () => {
    const records = {
      ...empty,
      checkpoints: [{ commitment: 41n, nullifier: 1n }],
    };
    expect(ownership(rows[1].event, rows[1].keys, ownIndex(records))).toBe(
      undefined,
    );
    expect(detailOf(records, rows[1], keyMap(rows))).toBe(undefined);
  });

  it("knows its own action in a batch by its checkpoint, not by the shared hash", () => {
    const records = {
      ...empty,
      checkpoints: [{ commitment: 41n, nullifier: 1n }],
      activity: [item({ id: hash, kind: "withdraw", txHash: hash })],
    };
    expect(ownership(rows[0].event, rows[0].keys, ownIndex(records))).toBe(
      "made",
    );
    // The hash names the batch: the other user's action in it stays theirs.
    expect(ownership(rows[1].event, rows[1].keys, ownIndex(records))).toBe(
      undefined,
    );
  });

  it("calls a payment to this account received, not its own action", () => {
    const records = {
      ...empty,
      activity: [item({ id: "arrival:62", kind: "receive", address: 2 })],
    };
    expect(ownership(rows[1].event, rows[1].keys, ownIndex(records))).toBe(
      "received",
    );
  });

  it("never takes the counterparty's leg of a private-quote trade for its own", () => {
    const records = {
      ...empty,
      legs: [
        {
          role: "taker" as const,
          pays: 42n,
          receives: { position: WETH, shares: 10n ** 24n, commitment: 62n },
        },
      ],
    };
    expect(ownership(rows[0].event, rows[0].keys, ownIndex(records))).toBe(
      "made",
    );
    expect(ownership(rows[1].event, rows[1].keys, ownIndex(records))).toBe(
      undefined,
    );
  });
});

describe("what an operation was", () => {
  const order = (
    fields: Partial<OwnRecords["intents"][number]["terms"]> = {},
    status: OwnRecords["intents"][number]["status"] = "open",
  ) => ({
    id: "0xorder",
    status,
    terms: {
      sellPosition: USDC,
      sellShares: 100_000000_000000n,
      buyPosition: WETH,
      startAmount: 30_000000000000000n,
      endAmount: 30_000000000000000n,
      auctionStart: BigInt(Math.floor((NOW - 3_600_000) / 1000)),
      expiresAt: BigInt(Math.floor((NOW + 3_600_000) / 1000)),
      recoveryHash: hint(77),
      ...fields,
    },
  });

  it("opens an order whose terms have no public recovery hash", () => {
    const intent = order({ recoveryHash: undefined });
    expect(detailOf({ intents: [intent] }, { intent })).toMatchObject({
      title: "Limit order",
      status: { label: "Open" },
      transactions: [],
    });
  });

  it("only opens the exact filled order's proof in a batch without recovery hints", () => {
    const hash = tx(800);
    const intent = {
      ...order({ recoveryHash: undefined }, "filled"),
      nullifiers: [tx(301)],
      fill: { transactionHash: hash, credit: 30_000000000000000n },
    };
    const rows = feed(
      [
        ...action(hash, 301n, 310n, [], ZeroHash),
        ...deposited(hash, INTENTS, WETH, intent.fill.credit, 311n, ZeroHash),
        ...action(hash, 302n, 312n, [], ZeroHash),
        ...deposited(hash, INTENTS, WETH, intent.fill.credit, 313n, ZeroHash),
      ],
      [
        { id: "first", kind: "action" },
        { id: "second", kind: "action" },
      ],
    );
    const index = ownIndex({ ...empty, intents: [intent] });
    expect(ownership(rows[0].event, rows[0].keys, index)).toBe("made");
    expect(ownership(rows[1].event, rows[1].keys, index)).toBeUndefined();
    expect(
      detailOf({ intents: [intent] }, rows[0], keyMap(rows)),
    ).toMatchObject({
      title: "Limit order",
      status: { label: "Filled" },
    });
  });

  it("a limit order, open, with what it sells and its floor", () => {
    const detail = detailOf({ intents: [order()] }, { intent: order() });
    expect(detail).toMatchObject({
      title: "Limit order",
      status: { label: "Open", tone: "pending" },
      transactions: [],
    });
    // Not yet filled: "When" is when it was placed.
    expect(detail?.time).toBe(NOW - 3_600_000);
    expect(rowsOf(detail)).toEqual({
      Sell: "100 USDC",
      "Receive at least": "0.03 WETH",
      Route: "Limit",
      Expires: "2026-11-26T13:00",
    });
    // Each side with its token's logo.
    expect(detail!.rows.find((row) => row.label === "Sell")?.token).toBe(
      "USDC",
    );
    expect(
      detail!.rows.find((row) => row.label === "Receive at least")?.token,
    ).toBe("WETH");
  });

  it("a limit order, cancelled or expired", () => {
    const cancelled = order({}, "cancelled");
    expect(
      detailOf({ intents: [cancelled] }, { intent: cancelled })?.status,
    ).toEqual({
      label: "Cancelled",
      tone: "ended",
    });
    // Past its expiry it reads expired at once, before the next sync.
    const lapsed = order({
      expiresAt: BigInt(Math.floor((NOW - 1000) / 1000)),
    });
    const detail = detailOf({ intents: [lapsed] }, { intent: lapsed });
    expect(detail?.status.label).toBe("Expired");
    expect(rowsOf(detail).Expiry).toBe("2026-11-26T11:59");
    // Nothing moved: the order only held its notes, which are free again.
    for (const ended of [
      detail,
      detailOf({ intents: [cancelled] }, { intent: cancelled }),
    ])
      expect(ended?.summary).toMatch(
        /Nothing was sold: its funds are in your balance, free to spend again\.$/,
      );
  });

  it("a market swap's auction, filled: what the fill credited, and the fill", () => {
    const hash = tx(4);
    const filled = order({ startAmount: 31_000000000000000n }, "filled");
    const rows = feed(
      [
        ...action(hash, 70n, 71n, [], hint(77)),
        ...deposited(hash, INTENTS, WETH, 30_500000000000000n, 72n, hint(77)),
      ],
      [{ id: hash, kind: "action" }],
    );
    const records = { intents: [filled] };
    // From the account's list, and from the pool's.
    for (const source of [{ intent: filled }, rows[0]]) {
      const detail = detailOf(records, source, keyMap(rows));
      // From the pool's row, "When" is the fill's block; from the list, when it was placed.
      expect(detail?.time).toBe(
        "event" in source ? source.event.time : NOW - 3_600_000,
      );
      expect(detail).toMatchObject({
        title: "Swap",
        status: { label: "Filled", tone: "done" },
        transactions: [{ label: "Fill", hash }],
      });
      expect(rowsOf(detail)).toEqual({
        Sold: "100 USDC",
        Received: "0.0305 WETH",
        "Effective rate": "1 USDC = 0.000305 WETH",
        Route: "Market",
      });
    }
  });

  it("a private-quote trade, from its leg", () => {
    const hash = tx(5);
    const rows = feed(
      [...action(hash, 80n, 81n, [82n]), ...action(hash, 90n, 91n, [92n])],
      [
        { id: `${hash}:0`, kind: "action" },
        { id: `${hash}:1`, kind: "action" },
      ],
    );
    const records = {
      activity: [
        item({ id: hash, kind: "swap", txHash: hash, detail: "100 USDC" }),
      ],
      legs: [
        {
          role: "taker" as const,
          pays: 82n,
          receives: {
            position: WETH,
            shares: 29_000000000000000_000000n,
            commitment: 92n,
          },
        },
      ],
    };
    const detail = detailOf(
      records,
      { activity: records.activity[0] },
      keyMap(rows),
    );
    expect(detail).toMatchObject({
      title: "Private quote",
      status: { label: "Complete" },
      transactions: [{ label: "Trade", hash }],
    });
    expect(rowsOf(detail)).toEqual({
      Sold: "100 USDC",
      Received: "0.029 WETH",
      "Effective rate": "1 USDC = 0.00029 WETH",
      Route: "Private quote",
    });
    expect(detailOf(records, rows[0], keyMap(rows))?.title).toBe(
      "Private quote",
    );
    expect(detailOf(records, rows[1], keyMap(rows))).toBe(undefined);
  });

  it("a market swap sent to solvers, before its order is read", () => {
    // Saved a moment ago, naming its order, which the account hasn't read yet.
    const detail = detailOf(
      {},
      {
        activity: item({
          id: "local-1",
          kind: "swap",
          intent: "0xorder",
          swapTo: "WETH",
        }),
      },
    );
    expect(detail).toMatchObject({
      title: "Swap",
      status: { label: "Sent to solvers", tone: "pending" },
    });
    expect(rowsOf(detail)).toMatchObject({
      Sell: "25 USDC",
      Received: "Awaiting fill",
    });
  });

  it("keeps the settled route and received amount when the old pool logs are unavailable", () => {
    const activity = item({
      id: tx(90),
      kind: "swap",
      txHash: tx(90),
      received: "0.029 WETH",
    });
    expect(detailOf({}, { activity })?.title).toBe("Swap");
    const rfq = detailOf({}, { activity: { ...activity, swapRoute: "rfq" } });
    expect(rfq?.title).toBe("Private quote");
    expect(rowsOf(rfq).Received).toBe("0.029 WETH");
  });

  it("a reclaimable send: who it went to and where it stands", () => {
    const hash = tx(6);
    const rows = feed(
      [...action(hash, 100n, 101n, [102n, 103n])],
      [{ id: hash, kind: "action" }],
    );
    const sent = item({
      id: hash,
      kind: "send",
      txHash: hash,
      recipient: "seal:bob",
    });
    const records = {
      activity: [sent],
      payments: [
        {
          commitment: 103n,
          kind: "reclaimable" as const,
          state: "pending" as const,
        },
      ],
    };
    const detail = detailOf(records, { activity: sent }, keyMap(rows));
    expect(detail).toMatchObject({
      title: "Reclaimable send",
      status: { label: "Not claimed yet", tone: "pending" },
      transactions: [{ label: "Sent", hash }],
    });
    expect(rowsOf(detail)).toEqual({ Sent: "25 USDC", To: "A SEAL address" });
    // Claimed: the recipient's claim is listed with it.
    const claim = tx(7);
    const claimed = detailOf(
      {
        activity: [sent],
        transfers: [
          {
            commitment: "103",
            transferTxHash: hash,
            role: "refund",
            settlement: { kind: "claimed", txHash: claim },
          },
        ],
      },
      { activity: sent },
    );
    expect(claimed?.status.label).toBe("Claimed");
    expect(claimed?.transactions).toEqual([
      { label: "Sent", hash },
      { label: "Claimed", hash: claim },
    ]);
  });

  it("a direct send, from its in-flight record", () => {
    const hash = tx(8);
    const sent = item({
      id: hash,
      kind: "send",
      txHash: hash,
      recipient: "seal:carol",
    });
    const detail = detailOf(
      {
        activity: [sent],
        inFlight: [
          {
            operation: "direct",
            state: "mined",
            createdAt: NOW,
            nullifiers: [110n],
            commitments: [111n, 112n],
            transactionHash: hash,
          },
        ],
      },
      { activity: sent },
    );
    expect(detail).toMatchObject({
      title: "Direct send",
      status: { label: "Complete" },
    });
  });

  it("a payment link: taken back, or expired", () => {
    const hash = tx(9);
    const rows = feed(
      [...action(hash, 120n, 121n, [122n])],
      [{ id: hash, kind: "action" }],
    );
    // A link's send saves no recipient.
    const sent = item({ id: hash, kind: "send", txHash: hash });
    const link = {
      commitment: 122n,
      kind: "link" as const,
      state: "pending" as const,
      expiresAt: NOW - 1000,
    };
    const expired = detailOf(
      { activity: [sent], payments: [link] },
      { activity: sent },
      keyMap(rows),
    );
    expect(expired).toMatchObject({
      title: "Payment link",
      status: { label: "Expired" },
    });
    expect(rowsOf(expired)).toEqual({
      Sent: "25 USDC",
      Expired: "2026-11-26T11:59",
    });
    const back = detailOf(
      { activity: [sent], payments: [{ ...link, settledAt: NOW }] },
      rows[0],
      keyMap(rows),
    );
    expect(back?.status.label).toBe("Taken back");
    // Claimed: the same as the link's row on Transfers.
    const claimed = detailOf(
      { activity: [sent], payments: [{ ...link, state: "consumed" }] },
      { activity: sent },
      keyMap(rows),
    );
    expect(claimed?.status).toEqual({ label: "Claimed", tone: "done" });
    // Its payment not yet seen on chain: still sending.
    const sending = detailOf(
      { activity: [sent], payments: [{ ...link, state: undefined }] },
      { activity: sent },
      keyMap(rows),
    );
    expect(sending?.status.label).toBe("Sending");
    // A link send's entry names its payment: read without its transaction or pool event.
    const named = item({ id: "link:122", kind: "send", txHash: "" });
    const byName = detailOf(
      {
        activity: [named],
        payments: [{ ...link, expiresAt: NOW + 1000, state: "consumed" }],
      },
      { activity: named },
    );
    expect(byName?.status).toEqual({ label: "Claimed", tone: "done" });
    expect(rowsOf(byName).Expires).toBeDefined();
    // Its payment unknown (an entry saved before sends named it): never claims it is unclaimed.
    const unknown = detailOf({ activity: [sent] }, { activity: sent });
    expect(unknown?.title).toBe("Payment link");
    expect(unknown?.status).toEqual({ label: "Sent", tone: "done" });
  });

  it("a payment received, at another address, and its pool event", () => {
    const hash = tx(10);
    const rows = feed(
      [...action(hash, 130n, 131n, [132n])],
      [{ id: hash, kind: "action" }],
    );
    const arrival = item({ id: "arrival:132", kind: "receive", address: 2 });
    for (const source of [{ activity: arrival }, rows[0]]) {
      const detail = detailOf({ activity: [arrival] }, source, keyMap(rows));
      expect(detail).toMatchObject({
        title: "Payment received",
        status: { label: "Complete" },
        summary:
          "Someone paid you privately. Only you and the sender can see how much you received.",
      });
      expect(rowsOf(detail)).toEqual({ Received: "25 USDC", At: "Address 2" });
    }
  });

  it("a reclaimable payment received, not yet claimed", () => {
    const hash = tx(11);
    const rows = feed(
      [...action(hash, 140n, 141n, [142n])],
      [{ id: hash, kind: "action" }],
    );
    const detail = detailOf(
      {
        transfers: [
          { commitment: "142", transferTxHash: hash, role: "recipient" },
        ],
      },
      rows[0],
      keyMap(rows),
    );
    expect(detail).toMatchObject({
      title: "Payment received",
      status: { label: "Not claimed yet", tone: "pending" },
      transactions: [{ label: "Payment", hash }],
    });
  });

  it("a claimed link and a move to the main balance", () => {
    expect(
      detailOf(
        {},
        { activity: item({ id: "claim:5", kind: "receive", address: 0 }) },
      )?.title,
    ).toBe("Payment link claimed");
    const moved = detailOf(
      {},
      { activity: item({ id: "move:6", kind: "receive", address: 3 }) },
    );
    expect(moved?.title).toBe("Moved to main balance");
    expect(rowsOf(moved).From).toBe("Address 3");
  });

  it("a reclaim: the transfer's settlement transaction", () => {
    const sentTx = tx(12);
    const reclaimTx = tx(13);
    const rows = feed(
      [...action(reclaimTx, 150n, 151n, [152n])],
      [{ id: reclaimTx, kind: "action" }],
    );
    const detail = detailOf(
      {
        transfers: [
          {
            commitment: "149",
            transferTxHash: sentTx,
            role: "refund",
            settlement: { kind: "reclaimed", txHash: reclaimTx },
          },
        ],
      },
      rows[0],
      keyMap(rows),
    );
    expect(detail).toMatchObject({
      title: "Payment reclaimed",
      transactions: [
        { label: "Reclaim", hash: reclaimTx },
        { label: "Sent", hash: sentTx },
      ],
    });
  });

  it("a withdrawal: the amount, where it went and its fee", () => {
    const hash = tx(14);
    const rows = feed(
      [
        ...action(hash, 160n, 161n),
        withdrawn(hash, WALLET, 24_900000n, 100000n),
      ],
      [{ id: hash, kind: "withdraw", mine: true }],
    );
    const detail = detailOf({}, rows[0], keyMap(rows));
    expect(detail).toMatchObject({
      title: "Withdrawal",
      transactions: [{ label: "Withdrawal", hash }],
    });
    expect(rowsOf(detail)).toEqual({
      Withdrawn: "24.9 USDC",
      To: "My wallet",
      Fee: "0.1 USDC",
    });
    // Its headline is what left and where it went; the fee is a fact under it.
    expect(detail!.rows.map((row) => [row.label, row.place])).toEqual([
      ["Withdrawn", "lead"],
      ["To", "lead"],
      ["Fee", undefined],
    ]);
    // An ETH exit names SealEth, not the wallet: no "To".
    const eth = tx(15);
    const exit = feed(
      [...action(eth, 170n, 171n), withdrawn(eth, ETH_APP, 1n)],
      [{ id: eth, kind: "withdraw", mine: true }],
    );
    expect(rowsOf(detailOf({}, exit[0], keyMap(exit))).To).toBe(undefined);
  });

  it("a deposit", () => {
    const hash = tx(16);
    const deposit = item({
      id: hash,
      kind: "deposit",
      txHash: hash,
      detail: "99.63 USDC",
    });
    const rows = feed(
      [...deposited(hash, WALLET, USDC, 99_630000n, 180n, hint(180))],
      [{ id: hash, kind: "deposit" }],
    );
    // Through SealEth or a sponsor the pool doesn't name the wallet: its hint does.
    const records = { activity: [deposit], credits: [hint(180)] };
    expect(
      ownership(
        rows[0].event,
        rows[0].keys,
        ownIndex({ ...empty, ...records }),
      ),
    ).toBe("made");
    const detail = detailOf(records, rows[0], keyMap(rows));
    expect(detail).toMatchObject({
      title: "Deposit",
      transactions: [{ label: "Deposit", hash }],
    });
    expect(rowsOf(detail).Deposited).toBe("99.63 USDC");
  });

  it("an earn or idle conversion, by where it went", () => {
    const hash = tx(17);
    const rows = feed(
      [
        ...action(hash, 190n, 191n, [192n]),
        ...conversion(hash, USDC, USDC_AAVE),
      ],
      [{ id: hash, kind: "action" }],
    );
    const converted = item({
      id: hash,
      kind: "combine",
      txHash: hash,
      detail: "50 USDC",
    });
    const detail = detailOf(
      { activity: [converted] },
      { activity: converted },
      keyMap(rows),
    );
    expect(detail?.title).toBe("Earn with Aave");
    expect(rowsOf(detail)).toEqual({
      Moved: "50 USDC",
      From: "USDC · Idle",
      To: "USDC · Aave",
    });
    const back = feed(
      [...action(tx(18), 200n, 201n), ...conversion(tx(18), USDC_AAVE, USDC)],
      [{ id: tx(18), kind: "action" }],
    );
    const own = { checkpoints: [{ commitment: 201n, nullifier: 0n }] };
    expect(detailOf(own, back[0], keyMap(back))?.title).toBe("Stop earning");
  });

  it("a note split, and an own action with no other record", () => {
    const hash = tx(21);
    const rows = feed(
      [...action(hash, 230n, 231n, [232n, 233n])],
      [{ id: hash, kind: "action" }],
    );
    const split = {
      inFlight: [
        {
          operation: "settle" as const,
          state: "mined" as const,
          createdAt: NOW,
          nullifiers: [230n],
          commitments: [232n, 233n, 231n],
        },
      ],
    };
    expect(detailOf(split, rows[0], keyMap(rows))?.title).toBe("Note split");
    const bare = detailOf(
      { checkpoints: [{ commitment: 231n, nullifier: 0n }] },
      rows[0],
      keyMap(rows),
    );
    expect(bare).toMatchObject({
      title: "Private action",
      transactions: [{ label: "Transaction", hash }],
    });
  });

  it("never guesses: a send tied to no record by an exact key says only what it knows", () => {
    const sent = item({ id: "local-2", kind: "send", recipient: "seal:dan" });
    const detail = detailOf(
      {
        activity: [sent],
        inFlight: [
          {
            operation: "transfer",
            state: "broadcast",
            createdAt: NOW,
            nullifiers: [240n],
            commitments: [241n],
            transactionHash: undefined,
          },
        ],
        payments: [
          { commitment: 241n, kind: "reclaimable", state: "prepared" },
        ],
      },
      { activity: sent },
    );
    // No hash, no commitment: the open payment beside it may be another send's.
    expect(detail).toMatchObject({
      title: "Private transfer",
      status: { label: "Complete" },
    });
  });
});

it("requests deferred payouts when Activity reads the pool directly", () => {
  expect(SEAL_ACTIVITY_TOPICS).toContain(
    SEAL_POOL.getEvent("PayoutDeferred")!.topicHash,
  );
});

it("distinguishes two withdrawals to the same recipient in a batch", () => {
  const hash = tx(902);
  const { events, keys } = sealPoolActivity(
    [
      ...action(hash, 5n, 6n),
      withdrawn(hash, WALLET, 25n),
      ...action(hash, 7n, 8n),
      log(hash, "Payout", [0n, 25n, 25n, WALLET, STRANGER, 0n]),
      log(hash, "PayoutDeferred", [WALLET, 25n]),
    ],
    { pool: POOL, chainId: 1, deploymentBlock: 0, positions: [] },
    () => NOW,
  );
  const paid = events.flatMap((e) => keys.get(e.id)!.withdrawals);
  expect(paid.map((p) => [p.asset, p.deferred])).toEqual([
    [ZeroHash, true],
    [USDC, undefined],
  ]);
});

it("marks only the withdrawal whose recipient refused its ETH", () => {
  const hash = tx(901);
  const { events, keys } = sealPoolActivity(
    [
      ...action(hash, 1n, 2n),
      log(hash, "Payout", [0n, 25n, 25n, WALLET, ZeroAddress, 0n]),
      log(hash, "PayoutDeferred", [WALLET, 25n]),
      ...action(hash, 3n, 4n),
      withdrawn(hash, STRANGER, 25n),
    ],
    {
      pool: POOL,
      chainId: 1,
      deploymentBlock: 0,
      intentAdapter: INTENTS,
      convertAdapter: CONVERT,
      positions: [],
    },
    () => NOW,
  );
  const paid = events.flatMap((e) => keys.get(e.id)!.withdrawals);
  expect(
    Object.fromEntries(paid.map((p) => [p.recipient, p.deferred])),
  ).toEqual({ [WALLET]: true, [STRANGER]: undefined });
});

describe("a collected payment's row", () => {
  it("is its note's: two payments of one commitment get a row each, and both name the commitment", () => {
    const first = collectRowId({ proof: { leaf: 77n }, index: 3 });
    const second = collectRowId({ proof: { leaf: 77n }, index: 9 });
    expect(first).not.toBe(second);
    const rows = [first, second].map((id) => item({ id, kind: "receive" }));
    expect([...ownIndex({ ...empty, activity: rows }).received]).toEqual([
      "77",
    ]);
    expect(detailOf({ activity: rows }, { activity: rows[1] })!.title).toBe(
      "Payment collected",
    );
    // A row saved before names the commitment alone, and still reads.
    const saved = item({ id: "collect:77", kind: "receive" });
    expect([...ownIndex({ ...empty, activity: [saved] }).received]).toEqual([
      "77",
    ]);
  });
});
