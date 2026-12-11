import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { InFlightRecord } from "@seal-pool/sdk/stark";
import { activate } from "../../../shared/i18n/core";
import ru from "../../../shared/i18n/locales/ru/app.json" with { type: "json" };
import type { SettlementOffer } from "../batch-settlement";
import { batchWaitRows } from "../use-batch-waits";
import { BatchWaits } from "./BatchWaits";
import { ActionReview } from "./FundsReview";

const text = (html: string) =>
  html
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
const record = (id: string, change: Partial<InFlightRecord> = {}) =>
  ({
    id,
    operation: "withdraw",
    state: "submitted",
    createdAt: 1,
    updatedAt: 1,
    deadline: 1_700_003_600n,
    nullifiers: [],
    commitments: [],
    notes: [],
    via: "relayer",
    route: "batch",
    quoteId: id,
    ...change,
  }) as InFlightRecord;
const label = {
  title: "Withdrawal",
  amount: "25 USDC",
  token: "USDC" as const,
  queuedAt: 1,
  deadline: 1_700_003_600,
};
const waits = (
  rows: Parameters<typeof batchWaitRows>[0],
  statuses: Parameters<typeof batchWaitRows>[2] = {},
  hidden = false,
) =>
  renderToStaticMarkup(
    <BatchWaits
      rows={batchWaitRows(
        rows,
        Object.fromEntries(rows.map((row) => [row.id, label])),
        statuses,
        () => "3:12 PM",
      )}
      busy={false}
      hidden={hidden}
      sendNow={() => {}}
      dismiss={() => {}}
    />,
  );

describe("the review of a batchable action", () => {
  const offer = (): SettlementOffer => ({
    direct: {
      fee: "0.40 USDC",
      review: { terms: [{ label: "Relay fee", value: "0.40 USDC" }] },
    },
    tiers: [4, 8, 16],
    windows: [3600, 14400, 43200],
    defaultTier: 8,
    relayer: {} as never,
    quote: async (tier, window) => ({
      tier,
      window,
      fee: "0.06 USDC",
      saving: 85,
      deadline: 1_700_003_600,
      review: { amount: "9.94 USDC" },
    }),
    onChange: () => {},
  });
  const review = (settlement?: SettlementOffer) =>
    renderToStaticMarkup(
      <ActionReview
        review={{
          title: "Review withdrawal",
          symbol: "USDC",
          amount: "9.60 USDC",
          summaryTitle: "Withdrawal terms",
          network: "Ethereum fork",
          details: [],
          note: "",
          terms: [{ label: "Relay fee", value: "0.40 USDC" }],
          relayed: true,
          settlement,
        }}
        busy={false}
        confirm={() => {}}
      />,
    );

  it("offers its own transaction first and the batch beside it", () => {
    const html = review(offer());
    const shown = text(html);
    expect(html.match(/type="radio"/g)).toHaveLength(2);
    expect(shown).toContain("When it settles");
    expect(shown).toContain(
      "Send now 0.40 USDC fee · settles in about a minute",
    );
    // The batch's fee comes from its own quote, asked once the review shows.
    expect(shown).toContain("Batched Getting fee…");
    // The default is its own transaction: its amount and terms show first.
    expect(html.indexOf('checked=""')).toBeLessThan(html.indexOf("Batched"));
    expect(shown).toContain("9.60 USDC");
    expect(shown).not.toContain("How long it may wait");
  });

  it("offers nothing more where the batch route isn't offered", () => {
    expect(review()).not.toContain('type="radio"');
  });
});

describe("batched actions in Activity", () => {
  it("say where each stands and never call one complete before it settles", () => {
    const shown = text(
      waits(
        [
          record(`0x${"01".repeat(32)}`),
          record(`0x${"02".repeat(32)}`),
          record(`0x${"03".repeat(32)}`, { released: true }),
          record(`0x${"04".repeat(32)}`, { state: "mined" }),
        ],
        { [`0x${"02".repeat(32)}`]: { wait: "settling" } },
      ),
    );
    expect(shown).toContain("Withdrawal 25 USDC Waiting for a batch");
    expect(shown).toContain(
      "It settles when the relayer has enough actions for a batch, by 3:12 PM.",
    );
    expect(shown).toContain("Settling Its batch is being settled on chain.");
    expect(shown).toContain(
      "Not settled The relayer dropped it, as no batch could settle it in time. Nothing was charged, and its funds are free again.",
    );
    // A settled one leaves this list for the Activity rows.
    expect(shown).not.toContain("Settled");
    expect(shown).not.toMatch(/complete/i);
    // Send now while waiting and once released; Dismiss only once it ended.
    expect(shown.match(/Send now/g)).toHaveLength(2);
    expect(shown.match(/Dismiss/g)).toHaveLength(1);
  });

  it("follow the chain over the relayer: expired once its deadline passed, whatever it last said", () => {
    const expired = (id: string) => record(id, { state: "expired" });
    const [queued, lost, checking, skipped] = batchWaitRows(
      [
        expired(`0x${"01".repeat(32)}`),
        expired(`0x${"02".repeat(32)}`),
        expired(`0x${"03".repeat(32)}`),
        expired(`0x${"04".repeat(32)}`),
      ],
      {},
      {
        // Read before the relayer stopped answering, or lost the slot.
        [`0x${"01".repeat(32)}`]: { wait: "queued" },
        [`0x${"02".repeat(32)}`]: { wait: "unknown" },
        [`0x${"03".repeat(32)}`]: { wait: "checking" },
        // The relayer's own account of how it ended stays.
        [`0x${"04".repeat(32)}`]: {
          wait: "skipped",
          reason: "nullifier spent",
        },
      },
      () => "3:12 PM",
    );
    for (const row of [queued, lost, checking]) {
      expect(row.wait).toBe("expired");
      expect(row.view.text).toEqual([
        "No batch formed before its time ran out.",
        "Nothing was charged, and its funds are free again.",
      ]);
      expect(row.view.sendNow).toBe(false);
      expect(row.view.dismiss).toBe(true);
    }
    expect(skipped.wait).toBe("skipped");
    // Settled once its outputs are in the pool, though the relayer last said it was queued.
    const [settled] = batchWaitRows(
      [record(`0x${"05".repeat(32)}`, { state: "mined" })],
      {},
      { [`0x${"05".repeat(32)}`]: { wait: "queued" } },
      () => "3:12 PM",
    );
    expect(settled.wait).toBe("settled");
  });

  it("hides amounts with balances, and shows nothing when nothing waits", () => {
    expect(text(waits([record(`0x${"01".repeat(32)}`)], {}, true))).toContain(
      "Withdrawal •••• Waiting for a batch",
    );
    expect(waits([record(`0x${"04".repeat(32)}`, { state: "mined" })])).toBe(
      "",
    );
  });

  it("is said in the person's language", () => {
    activate("ru", ru);
    try {
      const shown = text(waits([record(`0x${"01".repeat(32)}`)]));
      expect(shown).toContain("Вывод");
      expect(shown).toContain("Ждёт батча");
      expect(shown).toContain("Отправить сейчас");
    } finally {
      activate("en");
    }
  });
});

describe("a waiting slot's queue", () => {
  const live = {
    enabled: true,
    operations: ["transfer", "withdraw"],
    slots: 16,
    tiers: [4, 8, 16],
    defaultTier: 8,
    windows: [3600, 14400, 43200],
    marginBps: 1000,
    block: 1,
    updatedAt: 1,
    queue: {
      queued: 5,
      oldestWaitSeconds: 600,
      coverageBps: 6200,
      triggerGasPriceWei: 8_400_000_000n,
      toFill: { 4: 0, 8: 3, 16: 11 },
      nextDeadline: 2,
    },
    inFlight: null,
    gas: {
      priceWei: 1n,
      baseFeeWei: 1n,
      median30dWei: null,
      hours: 0,
      since: null,
      source: "ethereum-mainnet",
    },
    forecast: [{ tier: 8, window: 3600, etaSeconds: 1500, probability: 0.7 }],
    history: {
      admitted24h: 0,
      settled24h: 0,
      batches24h: 0,
      medianWaitSeconds: null,
      lastSettledAt: null,
      aggregationSeconds: null,
    },
  } as const;
  const shown = (wait?: "aggregating") =>
    renderToStaticMarkup(
      <BatchWaits
        rows={batchWaitRows(
          [record(`0x${"01".repeat(32)}`, { deadline: 4_000_000_000n })],
          {
            [`0x${"01".repeat(32)}`]: { ...label, tier: 8, window: 3600 },
          },
          wait ? { [`0x${"01".repeat(32)}`]: { wait } } : {},
          () => "3:12 PM",
        )}
        busy={false}
        queue={live as never}
        sendNow={() => {}}
        dismiss={() => {}}
      />,
    );

  it("shows the other proofs in its batch, its coverage, trigger gas, ETA and timeout", () => {
    const html = shown();
    expect(html).toContain('role="meter"');
    expect(html).toContain('aria-valuenow="62"');
    expect(html).toContain("width:62%");
    const said = text(html);
    expect(said).toContain("62% covered");
    expect(said).toContain("4 other proofs in its batch");
    expect(said).toContain("starts at 8.4 gwei or less");
    expect(said).toContain("likely in about 25 min");
    expect(said).toMatch(/times out at 3:12 PM, in \d+ h/);
    expect(said).toContain("Send now");
  });

  it("shows its batch's size and its timeout once the batch is under way", () => {
    const html = shown("aggregating");
    expect(html).not.toContain('role="meter"');
    // No batch in flight in this queue: the size isn't known, the timeout is.
    expect(text(html)).not.toContain("other proof");
    expect(text(html)).toMatch(/times out at 3:12 PM/);
  });
});
