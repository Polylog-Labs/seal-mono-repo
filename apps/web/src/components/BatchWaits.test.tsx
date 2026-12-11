import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { InFlightRecord } from "@seal-pool/sdk/stark";
import { activate } from "../../../shared/i18n/core";
import ru from "../../../shared/i18n/locales/ru/app.json" with { type: "json" };
import { batchTerm, settlementChoice } from "../batch-settlement";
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
  const review = (choice?: ReturnType<typeof settlementChoice>) =>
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
          choice,
        }}
        busy={false}
        confirm={() => {}}
      />,
    );

  it("offers its own transaction first and the batch beside it, each with its fee", () => {
    const html = review(
      settlementChoice({
        direct: {
          fee: "0.40 USDC",
          review: { terms: [{ label: "Relay fee", value: "0.40 USDC" }] },
        },
        batch: {
          fee: "0.06 USDC",
          seconds: 3600,
          review: {
            amount: "9.94 USDC",
            terms: [
              { label: "Relay fee", value: "0.06 USDC" },
              batchTerm(3600),
            ],
          },
        },
        onChange: () => {},
      }),
    );
    const shown = text(html);
    expect(html.match(/type="radio"/g)).toHaveLength(2);
    expect(shown).toContain("When it settles");
    expect(shown).toContain(
      "Send now 0.40 USDC fee · settles in about a minute",
    );
    expect(shown).toContain(
      "Batched 0.06 USDC fee · cheaper, settles with other actions within 60 min",
    );
    // The default is its own transaction: its amount and terms show first.
    expect(html.indexOf('checked=""')).toBeLessThan(html.indexOf("Batched"));
    expect(shown).toContain("9.60 USDC");
    expect(shown).not.toContain("Within 60 min, in a batch");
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
