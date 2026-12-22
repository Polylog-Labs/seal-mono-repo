import React, { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  BATCH_TAG,
  type BatchTier,
  type BatchWindow,
  type InFlightRecord,
  type PositionActionRelay,
  type RelayStatus,
} from "@seal-pool/sdk/stark";
import mock from "../../test-support/fork-deployment.ts";
import { testXWingKey } from "../../test-support/xwing-key";
import { ActionReview } from "../../src/components/FundsReview";
import { BatchWaits } from "../../src/components/BatchWaits";
import { AccountNotification } from "../../src/components/AccountNotification";
import {
  batchFollower,
  batchRelays,
  batchRoute,
  fundsRelay,
} from "../../src/seal-wallet";
import { useRelayBatch } from "../../src/relay-batch";
import { useBatchWaits, type BatchWaitWallet } from "../../src/use-batch-waits";
import {
  batchQueuedResult,
  batchSettledNotice,
  batchTerm,
  quoteBook,
  readBatchSlots,
  SEVERAL_HINT,
  slotHold,
  savingPercent,
  sendNowReview,
  sentNowResult,
  isPendingBatchWait,
  type BatchSlotLabel,
  type SettlementOffer,
} from "../../src/batch-settlement";
import { say, t } from "../../../shared/i18n/core";
import type { ActionReviewDetails } from "../../src/components/FundsReview";
import type { Config, TokenSymbol } from "../../src/types";
import "../../src/styles.css";
import "../../src/wallet-home.css";
import "../../src/ui-polish.css";
import "../../src/transaction-layout.css";
import "../../src/shell.css";
import "../../src/position-app.css";

/**
 * A withdrawal of 25 USDC reviewed with the batch route beside its own transaction, queued in a
 * batch and followed in Activity, through the app's own quotes (`fundsRelay`, `batchRelays`),
 * review (`ActionReview`, `SettlementPicker`, the queue it reads at `GET /relay/batch`), follower (`useBatchWaits`, `batchFollower`) and
 * list (`BatchWaits`). The relayer is whatever the test routes `https://intent.sealpool.app` to.
 * The wallet is a stand-in that keeps its in-flight records in localStorage, as an account keeps
 * them, so a reload follows them again; it follows a slot as the SDK's wallet does
 * (`followBatch`: settled marks it mined; any other end leaves it open, holding its notes until
 * the chain ends it), and sends one now on a fresh direct quote. `window.fixtureChain` stands in for the sync's reading of the chain.
 * Synthetic data for browser tests; never imported by the app.
 */
const RELAYER = "https://intent.sealpool.app";
const config = {
  ...mock,
  relayerUrl: RELAYER,
  relayerTransport: "private-queue",
  relayerSubmissionKey: testXWingKey("49"),
  sealPool: {
    ...mock.sealPool,
    batchSettlement: "0x00000000000000000000000000000000000000b5",
  },
} as unknown as Config;
const usdc = config.sealPool!.positions.find(
  (p) => p.symbol === "USDC" && p.mode === "idle",
)!;
const AMOUNT = 25_000000n;
const usd = (shares: bigint) =>
  `${(Number(shares) / 1e6).toLocaleString("en-US", { minimumFractionDigits: 2 })} USDC`;
/** A deadline as the waits say it: in UTC, so the test reads the same time anywhere. */
const until = (deadline: number) =>
  new Date(deadline * 1000).toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    timeZone: "UTC",
  });
const now = () => BigInt(Math.floor(Date.now() / 1000));
const load = <T,>(key: string, fallback: T): T =>
  JSON.parse(localStorage.getItem(key) ?? "null") ?? fallback;
const store = (key: string, value: unknown) =>
  localStorage.setItem(key, JSON.stringify(value));
type Stored = Omit<InFlightRecord, "deadline"> & { deadline: string };
const records = () =>
  load<Stored[]>("fixture:inflight", []).map(
    (r): InFlightRecord => ({ ...r, deadline: BigInt(r.deadline) }),
  );
const saveRecords = (all: InFlightRecord[]) =>
  store(
    "fixture:inflight",
    all.map((r) => ({ ...r, deadline: r.deadline.toString() })),
  );
const update = (id: string, change: Partial<InFlightRecord>) =>
  saveRecords(records().map((r) => (r.id === id ? { ...r, ...change } : r)));
const labels = () => readBatchSlots(load("fixture:labels", {}));
const saveLabels = (all: Record<string, BatchSlotLabel>) =>
  store("fixture:labels", all);
type Entry = { id: string; title: string; amount: string; hash: string };
const activity = () => load<Entry[]>("fixture:activity", []);
const record = (entry: Entry) =>
  store("fixture:activity", [entry, ...activity()]);

const proof = (relay: PositionActionRelay, batch: boolean) =>
  ({
    method: batch ? "batch" : "transact",
    proof: `0x${"11".repeat(64)}`,
    publicValues: `0x${"22".repeat(32)}`,
    recipient: "0x0000000000000000000000000000000000000000",
    relayer: relay.executor,
    fee: (relay.publicFee ?? 0n).toString(),
    actionHash: batch ? BATCH_TAG : `0x${"33".repeat(32)}`,
    memoHash: `0x${"44".repeat(32)}`,
    hint: `0x${"55".repeat(32)}`,
    expiry: Number(relay.deadline),
  }) as never;
const memo = `0x${"07".repeat(1502)}`;

let changed = () => {};
const wallet: BatchWaitWallet & {
  sendNow(id: string, relay: PositionActionRelay): Promise<string | undefined>;
} = {
  inFlight: records,
  async followBatch(id, relay, options) {
    const at = records().find((r) => r.id === id)!;
    const status = await (
      relay as unknown as {
        followBatch(id: string, options: object): Promise<RelayStatus>;
      }
    ).followBatch(at.quoteId!, { ...options, pollMilliseconds: 250 });
    if (status.state === "settled")
      update(id, { state: "mined", transactionHash: status.transactionHash });
    changed();
    return status;
  },
  async sendNow(id, relay) {
    if (relay.route === "batch")
      throw new Error("Send now goes on the direct route");
    const sent = await relay.submit("withdraw", proof(relay, false), memo);
    update(id, { state: "replaced" });
    return sent?.transactionHash;
  },
};

/**
 * What the account's sync reads from the chain (`reconcileInFlightRecords`), as the test says it:
 * a slot's outputs found in the pool (`mined`), or its deadline passed with its notes unspent
 * (`expired`). The relayer is not asked.
 */
(
  window as unknown as {
    fixtureChain: (id: string, state: "mined" | "expired") => void;
  }
).fixtureChain = (id, state) => {
  update(id, { state, updatedAt: Date.now() });
  changed();
};

/**
 * What the withdrawal's slot holds while it waits, as the app's review says it (`slotHold`): the
 * account's one 100 USDC note, whole, until its batch settles; nothing else stays free.
 */
const held = (deadline: bigint) =>
  slotHold({
    spend: "withdrawal",
    whole: 100_000000n,
    change: 100_000000n - AMOUNT,
    free: 0n,
    until: until(Number(deadline)),
    text: usd,
  });

type Review = ActionReviewDetails & { execute: () => Promise<void> };

function Fixture() {
  const [, render] = useState(0);
  changed = () => render((n) => n + 1);
  const [review, setReview] = useState<Review>();
  const [result, setResult] = useState<[string, string, string]>();
  const [notice, setNotice] = useState<string>();
  const [busy, setBusy] = useState(false);
  const follower = useMemo(() => () => batchFollower(config), []);
  const rows = useBatchWaits({
    wallet,
    relayer: follower,
    labels: labels(),
    until,
    settled: (id, status) => {
      const label = labels()[id];
      if (!label) return;
      const { [id]: _, ...rest } = labels();
      saveLabels(rest);
      record({
        id,
        title: label.title,
        amount: label.amount,
        hash: status?.transactionHash ?? "",
      });
      setNotice(batchSettledNotice(label.title, label.amount));
    },
    ended: () => render((n) => n + 1),
  });
  // Read every second here, where the app reads every 30 s, so the test needn't wait.
  const queue = useRelayBatch(
    config,
    1_000,
    rows.some((row) => isPendingBatchWait(row.wait)),
  );

  const withdraw = async () => {
    setResult(undefined);
    const [direct, route] = await Promise.all([
      fundsRelay(config, "withdraw", usdc.id, now()),
      batchRoute(config, "withdraw"),
    ]);
    const directFee = direct.publicFee ?? 0n;
    const directTerms = [
      { label: t("Relay fee"), value: usd(directFee), emphasis: true },
    ];
    let relay = direct;
    const slots = new Map<string, PositionActionRelay>();
    // Every slot from one relayer answer, as the app's review reads them.
    const answer =
      route && batchRelays(config, "withdraw", usdc.id, now(), { route });
    const settlement: SettlementOffer | undefined = route && {
      direct: { fee: usd(directFee), review: { terms: directTerms } },
      tiers: route.tiers,
      windows: route.windows,
      defaultTier: route.defaultTier,
      relayer: config,
      until,
      quote: quoteBook(async (tier: BatchTier, window: BatchWindow) => {
        const slot = (await answer)?.slot(tier, window);
        if (!slot) throw new Error("No batch route");
        const fee = slot.relay.publicFee ?? 0n;
        slots.set(`${tier}:${window}`, slot.relay);
        return {
          tier,
          window,
          fee: usd(fee),
          saving: savingPercent(directFee, fee),
          deadline: Number(slot.relay.deadline),
          review: {
            amount: usd(AMOUNT - fee),
            terms: [
              { label: t("Relay fee"), value: usd(fee), emphasis: true },
              batchTerm(window),
              ...held(slot.relay.deadline).terms,
            ],
            // As the app's batched review says it (`batchOffer`); the Send to several hint the
            // app gives a single payment's review rides along, so the page shows where it sits.
            note: (
              <>
                {say(held(slot.relay.deadline).note)} {say(SEVERAL_HINT)}{" "}
                <button type="button" className="text-button">
                  {t("Send to several")}
                </button>
              </>
            ),
          },
        };
      }),
      onChange: (slot) => {
        relay = (slot && slots.get(`${slot.tier}:${slot.window}`)) ?? direct;
      },
    };
    setReview({
      title: t("Review withdrawal"),
      symbol: "USDC" as TokenSymbol,
      amount: usd(AMOUNT - directFee),
      summaryTitle: t("Withdrawal terms"),
      network: "Ethereum fork",
      details: [],
      note: "",
      terms: directTerms,
      relayed: true,
      settlement,
      execute: async () => {
        if (relay.route === "batch") {
          const sent = await relay.submit("withdraw", proof(relay, true), memo);
          const id = `0x${relay.quoteId!.padStart(64, "0").slice(-64)}`;
          saveRecords([
            ...records(),
            {
              id,
              operation: "withdraw",
              state: "submitted",
              createdAt: Date.now(),
              updatedAt: Date.now(),
              deadline: relay.deadline,
              nullifiers: [],
              commitments: [],
              notes: [],
              via: "relayer",
              route: "batch",
              quoteId: relay.quoteId,
              relayer: relay.executor,
            },
          ]);
          saveLabels({
            ...labels(),
            [id]: {
              title: "Withdrawal",
              amount: usd(AMOUNT - (relay.publicFee ?? 0n)),
              token: "USDC",
              queuedAt: Date.now(),
              deadline: Number(relay.deadline),
              tier: relay.tier,
              window: relay.timeoutSeconds as BatchWindow,
            },
          });
          if (!sent?.status) throw new Error("The relayer didn’t queue it");
          setResult(batchQueuedResult(until(Number(relay.deadline))));
          return;
        }
        const sent = await relay.submit("withdraw", proof(relay, false), memo);
        record({
          id: sent?.transactionHash ?? "",
          title: "Withdrawal",
          amount: usd(AMOUNT - directFee),
          hash: sent?.transactionHash ?? "",
        });
        setResult(["Withdrawal sent", "Sent", ""]);
      },
    });
  };

  const sendNow = (row: (typeof rows)[number]) => {
    setResult(undefined);
    void fundsRelay(config, "withdraw", usdc.id, now()).then((relay) =>
      setReview({
        title: t("Send it now"),
        symbol: "USDC" as TokenSymbol,
        amount: row.label?.amount ?? "",
        summaryTitle: t("Send now terms"),
        confirmLabel: t("Send now"),
        network: "Ethereum fork",
        relayed: true,
        ...sendNowReview(
          row.label?.title ?? "Withdrawal",
          usd(relay.publicFee ?? 0n),
        ),
        execute: async () => {
          const hash = await wallet.sendNow(row.id, relay);
          const label = labels()[row.id];
          saveLabels({ ...labels(), [row.id]: { ...label, sentNow: true } });
          record({
            id: hash ?? row.id,
            title: label.title,
            amount: label.amount,
            hash: hash ?? "",
          });
          setResult(sentNowResult());
        },
      }),
    );
  };
  const dismiss = (row: (typeof rows)[number]) => {
    const { [row.id]: _, ...rest } = labels();
    saveLabels(rest);
    render((n) => n + 1);
  };

  return (
    <div className="app-shell">
      <main style={{ padding: 16, maxWidth: 900, margin: "0 auto" }}>
        {notice && (
          <AccountNotification
            message={notice}
            dismiss={() => setNotice(undefined)}
          />
        )}
        <button type="button" className="button" onClick={withdraw}>
          Withdraw 25 USDC
        </button>
        {review && !result && (
          <section className="panel">
            {/* The app's review modal says its title. */}
            <h2>{say(review.title)}</h2>
            <ActionReview
              review={review}
              busy={busy}
              confirm={() => {
                setBusy(true);
                void review.execute().finally(() => {
                  setBusy(false);
                  setReview(undefined);
                });
              }}
            />
          </section>
        )}
        {result && (
          <section className="panel" data-testid="result">
            <h2>{say(result[0])}</h2>
            <strong>{say(result[1])}</strong>
            <p>{say(result[2])}</p>
          </section>
        )}
        <section className="panel" aria-label={t("Activity")}>
          <BatchWaits
            rows={rows}
            busy={busy}
            hidden={false}
            queue={queue}
            sendNow={sendNow}
            dismiss={dismiss}
          />
          <ul data-testid="activity">
            {activity().map((entry) => (
              <li key={entry.id} data-hash={entry.hash}>
                {entry.title} {entry.amount}
              </li>
            ))}
          </ul>
        </section>
      </main>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Fixture />
  </React.StrictMode>,
);
