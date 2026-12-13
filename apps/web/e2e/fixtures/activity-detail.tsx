import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { formatUnits, toBeHex, ZeroAddress, ZeroHash, type Log } from "ethers";
import mock from "../../test-support/fork-deployment.ts";
import {
  activityDetail,
  activitySwap,
  ownIndex,
  ownership,
  type ActivityDetail,
  type DetailFormat,
  type DetailRow,
  type OwnRecords,
} from "../../src/activity-detail";
import { listedAsOrder, swapRow } from "../../src/activity-swaps";
import {
  ActivityPanel,
  ActivityRows,
  type AccountActivityRow,
} from "../../src/components/AccountSurfaces";
import {
  ActivityDetailView,
  activityDate,
} from "../../src/components/ActivityDetail";
import { sealPoolActivity } from "../../src/seal-pool-activity";
import { SEAL_POOL } from "@seal-pool/sdk/stark";
import { transactionLink } from "../../src/transaction-explorer";
import { applyAppearance, readAppearance } from "../../src/use-theme";
import type { Activity, Config } from "../../src/types";
// The application's stylesheets, in main.tsx's order.
import "../../src/styles.css";
import "../../src/preview/preview.css";
import "../../src/wallet-home.css";
import "../../src/ui-polish.css";
import "../../src/transaction-layout.css";
import "../../src/mobile-improvements.css";
import "../../src/info-tooltip.css";
import "../../src/swap-dialog.css";
import "../../src/compact-modals.css";
import "../../src/account-polish.css";
import "../../src/shell.css";
import "../../src/mobile-fit.css";

/**
 * The Activity page’s expandable rows for an account with a few actions of its own among
 * strangers' pool activity, through the same matching and detail as the app: a filled limit
 * order, a reclaimable send, a private-quote trade (batched with the maker's leg), a deposit
 * and a withdrawal; and two strangers' private actions and a stranger's withdrawal.
 * Synthetic data for browser tests; never imported by the application.
 */
applyAppearance(readAppearance());
const config = mock as unknown as Config;
const pool = config.walletDeployment!;
const positions = pool.positions;
const usdc = positions.find((p) => p.symbol === "USDC" && p.mode === "idle")!;
const weth = positions.find((p) => p.symbol === "WETH" && p.mode === "idle")!;
const wallet = "0x7777777777777777777777777777777777777777";
const stranger = "0x9999999999999999999999999999999999999999";
const now = Date.now();
const MIN = 60_000;
const hex = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
let index = 0;
const blocks = new Map<string, number>();
const log = (tx: string, name: string, args: unknown[]) =>
  ({
    ...SEAL_POOL.encodeEventLog(name, args),
    address: config.pool,
    transactionHash: tx,
    blockNumber: blocks.get(tx)!,
    index: index++,
  }) as unknown as Log;
const proved = (
  tx: string,
  nf: bigint,
  change: bigint,
  outputs: bigint[],
  hint = ZeroHash,
) =>
  log(tx, "Transact", [
    toBeHex(nf, 32),
    ZeroHash,
    toBeHex(outputs[0] ?? 0n, 32),
    toBeHex(change, 32),
    toBeHex(outputs[1] ?? 0n, 32),
    index,
    ZeroHash,
    hint,
  ]);
const at = (tx: string, minutesAgo: number) => {
  blocks.set(tx, 1_000_000 - minutesAgo * 5);
  return tx;
};
const DEPOSIT = at(hex(0xd1), 300),
  FILL = at(hex(0xf1), 240),
  STRANGER_1 = at(hex(0x51), 200),
  SEND = at(hex(0xa2), 150),
  TRADE = at(hex(0xa3), 90),
  STRANGER_2 = at(hex(0x52), 60),
  STRANGER_EXIT = at(hex(0x53), 40),
  EXIT = at(hex(0xa4), 20);
const ORDER_HINT = hex(0x0de7);
const DEPOSIT_HINT = hex(0xde90);
const logs = [
  log(DEPOSIT, "Deposit", [
    usdc.id,
    hex(100),
    index,
    1000_000000n,
    1000_000000n,
    DEPOSIT_HINT,
  ]),
  proved(FILL, 110n, 111n, [112n], ORDER_HINT),
  log(FILL, "Payout", [
    usdc.id,
    100_000000n,
    100_000000n,
    pool.intents,
    ZeroAddress,
    0n,
  ]),
  log(FILL, "Deposit", [
    weth.id,
    hex(113),
    index,
    30_400000000000000n,
    30_400000000000000n,
    ORDER_HINT,
  ]),
  proved(STRANGER_1, 200n, 201n, [202n, 203n]),
  proved(SEND, 120n, 121n, [122n, 123n]),
  proved(TRADE, 130n, 131n, [132n]),
  proved(TRADE, 300n, 301n, [302n]),
  proved(STRANGER_2, 210n, 211n, [212n]),
  proved(STRANGER_EXIT, 220n, 221n, []),
  log(STRANGER_EXIT, "Payout", [
    usdc.id,
    40_000000n,
    40_000000n,
    stranger,
    ZeroAddress,
    0n,
  ]),
  proved(EXIT, 140n, 141n, []),
  log(EXIT, "Payout", [
    usdc.id,
    200_000000n,
    199_900000n,
    wallet,
    stranger,
    100000n,
  ]),
];
const timeOf = (block: number) => now - ((1_000_000 - block) / 5) * MIN;
const positionAt = (address: string) =>
  positions.find((p) => p.id.toLowerCase() === address.toLowerCase());
const { events, keys } = sealPoolActivity(logs, config.sealPool!, timeOf);

const item = (
  fields: Partial<Activity> & Pick<Activity, "id" | "kind">,
): Activity => ({
  token: "USDC",
  amount: "0",
  timestamp: now,
  txHash: "",
  ...fields,
});
const records: OwnRecords = {
  activity: [
    item({
      id: EXIT,
      kind: "withdraw",
      txHash: EXIT,
      detail: "200 USDC",
      timestamp: now - 20 * MIN,
    }),
    item({
      id: TRADE,
      kind: "swap",
      txHash: TRADE,
      detail: "500 USDC",
      timestamp: now - 90 * MIN,
    }),
    item({
      id: SEND,
      kind: "send",
      txHash: SEND,
      detail: "25 USDC",
      recipient: "seal:alice",
      timestamp: now - 150 * MIN,
    }),
    item({
      id: DEPOSIT,
      kind: "deposit",
      txHash: DEPOSIT,
      detail: "1,000 USDC",
      timestamp: now - 300 * MIN,
    }),
  ],
  intents: [
    {
      id: "0xorder",
      status: "filled",
      fill: {
        transactionHash: FILL,
        block: blocks.get(FILL),
        credit: 30_400000000000000n,
      },
      terms: {
        sellPosition: usdc.id,
        sellShares: 100_000000_000000n,
        buyPosition: weth.id,
        startAmount: 30_000000000000000n,
        endAmount: 30_000000000000000n,
        auctionStart: BigInt(Math.floor((now - 260 * MIN) / 1000)),
        expiresAt: BigInt(Math.floor((now + 1440 * MIN) / 1000)),
        recoveryHash: ORDER_HINT,
      },
    },
  ],
  legs: [
    {
      role: "taker",
      pays: 132n,
      receives: {
        position: weth.id,
        shares: 151_200000000000000_000000n,
        commitment: 302n,
      },
    },
  ],
  inFlight: [],
  payments: [
    { commitment: 123n, kind: "reclaimable", to: "Alice", state: "pending" },
  ],
  transfers: [],
  checkpoints: [111n, 121n, 131n, 141n].map((commitment) => ({
    commitment,
    nullifier: 0n,
  })),
  credits: [DEPOSIT_HINT],
};
const index_ = ownIndex(records);
const amount = (units: bigint, decimals: number, symbol: string) =>
  `${Number(formatUnits(units, decimals)).toLocaleString("en-US", { maximumFractionDigits: 6 })} ${symbol}`;
const format: DetailFormat = {
  shares: (id, shares) => {
    const p = positionAt(id);
    return p && amount(shares, p.decimals + 6, p.symbol);
  },
  assets: (id, units) => {
    const p = positionAt(id);
    return p && amount(units, p.decimals, p.symbol);
  },
  token: (id) => {
    const p = positionAt(id);
    return p && { symbol: p.symbol, decimals: p.decimals };
  },
  shareUnits: (id, shares) => (positionAt(id) ? shares / 10n ** 6n : undefined),
  position: (id) => {
    const p = positionAt(id);
    return p && `${p.symbol} · ${p.mode === "idle" ? "Idle" : "Aave"}`;
  },
  mode: (id) => positionAt(id)?.mode,
  date: activityDate,
  name: (address) =>
    address.toLowerCase() === wallet
      ? "Your funding wallet"
      : address.startsWith("seal:")
        ? "Alice"
        : undefined,
  address: (n) => (n === 0 ? "Main address" : `Address ${n}`),
  intents: pool.intents!.toLowerCase(),
  eth: pool.eth?.toLowerCase(),
  now,
};
const context = { records, index: index_, keys, format };
const ago = (time: number) =>
  `${Math.max(1, Math.round((now - time) / MIN))} min ago`;

/**
 * Every kind of detail, each under an open row, for the layout checks and screenshots
 * (`?scope=gallery`): the details as `activityDetail` writes them, written out by hand.
 */
const GALLERY: [string, string, ActivityDetail][] = (() => {
  const done = { label: "Complete", tone: "done" } as const;
  const tx = (label: string, n: number) => ({ label, hash: hex(0xd00 + n) });
  const sent = (value: string, token = "USDC"): DetailRow => ({
    label: "Sent",
    value,
    amount: "nearest",
    token,
    place: "lead",
  });
  const lead = (label: string, value: string, token?: string): DetailRow => ({
    label,
    value,
    amount: "nearest",
    token,
    place: "lead",
  });
  const time = now - 30 * MIN;
  return [
    [
      "Swap",
      "Market swap",
      {
        title: "Market swap",
        summary: "A solver filled it in one private transaction.",
        status: { label: "Filled", tone: "done" },
        time,
        rows: [
          lead("Sold", "50.000014 USDT", "USDT"),
          lead("Received", "49.975512 USDC", "USDC"),
          { label: "Effective rate", value: "1 USDT = 0.9995 USDC" },
          { label: "Route", value: "Market", place: "meta" },
        ],
        transactions: [tx("Fill", 1)],
      },
    ],
    [
      "Limit order",
      "Open order",
      {
        title: "Limit order",
        summary:
          "Solvers fill it at your price or better until it expires. Unfilled, nothing leaves your balance.",
        status: { label: "Open", tone: "pending" },
        time,
        rows: [
          lead("Sell", "1,250 USDC", "USDC"),
          lead("Receive at least", "0.4102 WETH", "WETH"),
          { label: "Route", value: "Limit", place: "meta" },
          { label: "Expires", value: activityDate(now + 6 * 3600_000) },
        ],
        transactions: [],
      },
    ],
    [
      "Private quote",
      "RFQ trade",
      {
        title: "Private quote",
        summary: "A maker quoted it privately and both sides settled together.",
        status: done,
        time,
        rows: [
          lead("Sold", "500 USDC", "USDC"),
          lead("Received", "0.1512 WETH", "WETH"),
          { label: "Effective rate", value: "1 USDC = 0.000302 WETH" },
          { label: "Route", value: "Private quote", place: "meta" },
        ],
        transactions: [tx("Trade", 2)],
      },
    ],
    [
      "Deposit",
      "Deposit",
      {
        title: "Deposit",
        summary:
          "Public: the amount is on chain. What you do with it next is private.",
        status: done,
        time,
        rows: [lead("Deposited", "1,000 USDC", "USDC")],
        transactions: [tx("Deposit", 3)],
      },
    ],
    [
      "Direct send",
      "Direct",
      {
        title: "Direct send",
        summary:
          "Final: it went straight to their balance, with nothing to claim.",
        status: done,
        time,
        rows: [sent("75 USDC"), { label: "To", value: "Alice", place: "lead" }],
        transactions: [tx("Sent", 4)],
      },
    ],
    [
      "Reclaimable send",
      "Reclaimable, claimed",
      {
        title: "Reclaimable send",
        summary:
          "If unclaimed, you can take it back 7 days after the pool first includes it in a committed root.",
        status: { label: "Claimed", tone: "done" },
        time,
        rows: [
          sent("0.25 WETH", "WETH"),
          {
            label: "To",
            value: "A SEAL address",
            place: "lead",
          },
        ],
        transactions: [tx("Sent", 5), tx("Claimed", 6)],
      },
    ],
    [
      "Payment link",
      "Link",
      {
        title: "Payment link",
        summary:
          "Anyone with the link can claim it. Unclaimed, it comes back to you.",
        status: { label: "Not claimed yet", tone: "pending" },
        time,
        rows: [
          sent("20 USDC"),
          { label: "Expires", value: activityDate(now + 7 * 86_400_000) },
        ],
        transactions: [tx("Sent", 7)],
      },
    ],
    [
      "Received transfer",
      "Payment received",
      {
        title: "Payment received",
        summary:
          "Someone paid you privately. Only you and the sender can see how much you received.",
        status: { label: "Claimed", tone: "done" },
        time,
        rows: [
          lead("Received", "120 USDC", "USDC"),
          { label: "At", value: "Main address" },
        ],
        transactions: [tx("Payment", 8), tx("Claim", 9)],
      },
    ],
    [
      "Payment claimed",
      "Claim",
      {
        title: "Payment link claimed",
        summary: "You claimed a payment link. It’s in your main balance.",
        status: done,
        time,
        rows: [lead("Claimed", "20 USDC", "USDC")],
        transactions: [tx("Claim", 10)],
      },
    ],
    [
      "Transfer reclaimed",
      "Reclaim",
      {
        title: "Payment reclaimed",
        summary: "An unclaimed payment came back to your balance.",
        status: done,
        time,
        rows: [lead("Reclaimed", "25 USDC", "USDC")],
        transactions: [tx("Reclaim", 11), tx("Sent", 12)],
      },
    ],
    [
      "Withdrawal",
      "Withdrawal",
      {
        title: "Withdrawal",
        summary: "Public: the amount and the receiving address are on chain.",
        status: done,
        time,
        rows: [
          lead("Withdrawn", "200 USDC", "USDC"),
          { label: "To", value: "Your funding wallet", place: "lead" },
          { label: "Fee", value: "0.1 USDC", amount: "up" },
        ],
        transactions: [tx("Withdrawal", 13)],
      },
    ],
    [
      "Position conversion",
      "Earn",
      {
        title: "Earn with Aave",
        summary: "Moved into Aave, where it earns variable yield.",
        status: done,
        time,
        rows: [
          lead("Moved", "300 USDC", "USDC"),
          { label: "From", value: "USDC · Idle" },
          { label: "To", value: "USDC · Aave" },
        ],
        transactions: [tx("Conversion", 14)],
      },
    ],
    [
      "Private action",
      "Note split",
      {
        title: "Note split",
        summary:
          "A private change to your own notes, such as splitting one for an order. Nothing left your account.",
        status: { label: "Confirming", tone: "pending" },
        time,
        rows: [],
        transactions: [tx("Transaction", 15)],
      },
    ],
  ];
})();

function Gallery() {
  return (
    <ActivityPanel title="Activity">
      <ActivityRows
        empty={null}
        rows={GALLERY.map(([title, detail, value], n) => ({
          id: `gallery-${n}`,
          title,
          detail,
          date: value.time,
          amount: value.rows.find((row) => row.place === "lead")?.value,
          status: value.status.label,
          settled: value.status.tone === "done",
          onToggle: () => undefined,
          expandedContent: (
            <ActivityDetailView
              detail={value}
              chainId={config.chainId}
              showTitle={value.title !== title}
            />
          ),
        }))}
      />
    </ActivityPanel>
  );
}

function ActivityFixture() {
  const [scope, setScope] = useState<"mine" | "pool">(
    new URLSearchParams(location.search).get("scope") === "pool"
      ? "pool"
      : "mine",
  );
  const [open, setOpen] = useState<string>();
  const detail = (() => {
    if (!open) return undefined;
    const [kind] = open.split(":", 1);
    const id = open.slice(kind.length + 1);
    if (kind === "activity") {
      const entry = records.activity.find((a) => a.id === id);
      return entry && activityDetail({ activity: entry }, context);
    }
    if (kind === "intent") {
      const intent = records.intents.find((i) => i.id === id);
      return intent && activityDetail({ intent }, context);
    }
    const event = events.find((e) => e.id === id);
    return event && activityDetail({ event, keys: keys.get(id) }, context);
  })();
  const opening = (
    row: AccountActivityRow,
    key: string,
  ): AccountActivityRow => ({
    ...row,
    onToggle: () => setOpen((current) => (current === key ? undefined : key)),
    expandedContent: open === key && detail && (
      <ActivityDetailView
        detail={detail}
        chainId={config.chainId}
        showTitle={detail.title !== row.title}
      />
    ),
  });
  const titles: Record<Activity["kind"], string> = {
    deposit: "Deposit",
    send: "Private transfer",
    receive: "Received transfer",
    withdraw: "Withdrawal",
    combine: "Position conversion",
    swap: "Swap",
    margin: "Margin trade",
    reclaim: "Transfer reclaimed",
  };
  // As the app: a swap's row is the same reading as its detail (`activitySwap`).
  const mine: AccountActivityRow[] = [
    ...records.activity
      .filter((entry) => !listedAsOrder(entry, records.intents))
      .map((entry) => {
        const swap =
          entry.kind === "swap"
            ? activitySwap({ activity: entry }, context)
            : undefined;
        return opening(
          {
            id: entry.id,
            title: titles[entry.kind],
            detail: entry.kind === "send" ? "To Alice" : "Private account",
            date: entry.timestamp,
            amount: entry.detail,
            asset: entry.token,
            status: "Complete",
            settled: true,
            incoming: entry.kind === "deposit",
            ...(swap && swapRow(swap)),
          },
          `activity:${entry.id}`,
        );
      }),
    ...records.intents.map((intent) =>
      opening(
        {
          id: intent.id,
          detail: "USDC · Idle → WETH · Idle",
          date: Number(intent.terms.auctionStart) * 1000,
          ...swapRow(activitySwap({ intent }, context)!),
        },
        `intent:${intent.id}`,
      ),
    ),
  ];
  const poolRows: AccountActivityRow[] = events.map((event) => {
    const own = ownership(event, keys.get(event.id), index_);
    const title = {
      deposit: "Deposit",
      withdraw: "Withdrawal",
      action: "Private action",
    }[event.kind];
    const row: AccountActivityRow = {
      id: event.id,
      title,
      // As the app: its transaction on the explorer, beside the row.
      link: transactionLink(config.chainId, event.transaction, title),
      detail:
        ago(event.time) +
        (own === "made" ? " · Yours" : own === "received" ? " · To you" : ""),
      date: event.time,
      amount:
        event.kind !== "action" && event.amount !== undefined
          ? `${event.amount.toLocaleString("en-US")} ${event.symbol}`
          : "Hidden",
      concealed: event.kind === "action",
      asset: event.kind !== "action" ? event.symbol : undefined,
      incoming: event.kind === "deposit",
      private: event.kind === "action",
      status: "",
      settled: true,
    };
    return own ? opening(row, `pool:${event.id}`) : row;
  });
  return (
    <ActivityPanel
      title="Activity"
      action={
        <div
          className="activity-scope"
          role="group"
          aria-label="Whose activity"
        >
          {(
            [
              ["mine", "My activity"],
              ["pool", "Pool activity"],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              aria-pressed={scope === value}
              onClick={() => {
                setOpen(undefined);
                setScope(value);
              }}
            >
              {label}
            </button>
          ))}
        </div>
      }
    >
      <ActivityRows rows={scope === "mine" ? mine : poolRows} empty={null} />
    </ActivityPanel>
  );
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <div className="app-shell">
      <div className="main-column">
        <div className="app-body">
          <main id="main-content">
            {new URLSearchParams(location.search).get("scope") === "gallery" ? (
              <Gallery />
            ) : (
              <ActivityFixture />
            )}
          </main>
        </div>
      </div>
    </div>
  </React.StrictMode>,
);
