import { afterEach, describe, expect, it } from "vitest";
import {
  RFQ_STEPS,
  advanceRfqProgress,
  failRfqProgress,
  readRfqProgress,
  rfqProgressRunning,
  rfqProgressSteps,
  rfqStepIndex,
  setRfqProgress,
  startRfqProgress,
  stepDurationText,
  takesQuote,
  updateRfqProgress,
  type RfqProgress,
} from "./rfq-progress";
import { RFQ_STAGE_TEXT } from "./rfq-route";

const MAKER = "0xc6f4d586cc41bbd3726bf0543ddfbcb76d9a0c51";
const REQUEST = `0x${"11".repeat(32)}`;
const HASH = `0x${"ab".repeat(32)}`;
const quote = { maker: MAKER, validUntil: 1_000, buyShares: 25n };
const start = (now = 0) =>
  startRfqProgress(
    { ...quote, requestId: REQUEST, chainId: 11155111, round: 3 },
    now,
  );
/** The stages `acceptQuote` reports, each at `ms`. */
function run(
  stages: [Parameters<typeof advanceRfqProgress>[1], number, string?][],
) {
  return stages.reduce<RfqProgress>(
    (progress, [stage, at, transactionHash]) =>
      advanceRfqProgress(progress, stage, { transactionHash }, at),
    start(),
  );
}

afterEach(() => setRfqProgress(undefined));

describe("a maker trade's steps", () => {
  it("groups the stages the taker reports into five steps", () => {
    expect(RFQ_STEPS.map((step) => step.title)).toEqual([
      "Proof generated",
      "Sent to the maker",
      "Maker signed its side",
      "Confirmed on chain",
      "Private balance updated",
    ]);
    // The steps the taker runs itself say so while they run, and before.
    expect(RFQ_STEPS.slice(0, 2)).toEqual([
      {
        title: "Proof generated",
        running: "Generating proof",
        waiting: "Generate proof",
      },
      {
        title: "Sent to the maker",
        running: "Sending to the maker",
        waiting: "Send to the maker",
      },
    ]);
    expect(
      (
        [
          "fee",
          "proving",
          "proved",
          "accepted",
          "maker-leg",
          "submitting",
          "settling",
          "confirmed",
          "settled",
        ] as const
      ).map(rfqStepIndex),
    ).toEqual([0, 0, 1, 2, 3, 3, 3, 4, 5]);
  });

  it("says how long each finished step took and what the running one is doing", () => {
    const progress = run([
      ["proving", 100],
      ["proved", 2_900],
      ["accepted", 3_300],
      ["maker-leg", 17_300],
      ["settling", 17_800],
    ]);
    const { steps, active, failed } = rfqProgressSteps(progress, 23_300);
    expect(active).toBe(3);
    expect(failed).toBe(false);
    expect(steps).toEqual([
      { ...RFQ_STEPS[0], detail: "2.9 s" },
      { ...RFQ_STEPS[1], detail: "0.4 s" },
      { title: "Maker signed its side", detail: "14 s" },
      {
        title: "Confirmed on chain",
        detail: `${RFQ_STAGE_TEXT.settling} · 6 s`,
      },
      { title: "Private balance updated" },
    ]);
    expect(rfqProgressRunning(progress)).toBe(true);
  });

  it("never moves back, and is done once settled", () => {
    let progress = run([
      ["proving", 100],
      ["proved", 1_000],
      ["accepted", 1_200],
    ]);
    progress = advanceRfqProgress(progress, "proving", {}, 1_500);
    expect(progress.stage).toBe("accepted");
    progress = run([
      ["proved", 1_000],
      ["accepted", 1_200],
      ["maker-leg", 5_000],
      ["settling", 5_100],
      ["confirmed", 9_000],
      ["settled", 9_800],
    ]);
    const { steps, active } = rfqProgressSteps(progress, 20_000);
    expect(active).toBe(RFQ_STEPS.length);
    expect(steps.at(-1)).toEqual({
      title: "Private balance updated",
      detail: "0.8 s",
    });
    expect(rfqProgressRunning(progress)).toBe(false);
  });

  it("keeps the transaction once known, the settled one over a relayer's report", () => {
    const reported = `0x${"cd".repeat(32)}`;
    let progress = run([
      ["accepted", 1_000],
      ["settling", 2_000, reported],
    ]);
    expect(progress.transactionHash).toBe(reported);
    progress = advanceRfqProgress(
      progress,
      "confirmed",
      { transactionHash: HASH },
      3_000,
    );
    expect(progress.transactionHash).toBe(HASH);
    progress = advanceRfqProgress(
      progress,
      "settled",
      { transactionHash: "0x12" },
      3_500,
    );
    expect(progress.transactionHash).toBe(HASH);
  });

  it("leaves out the time of a step the trade went past without a report", () => {
    // A taker that reports no `proved`: proving runs until the leg is sent.
    const progress = run([
      ["proving", 100],
      ["accepted", 4_000],
    ]);
    const { steps } = rfqProgressSteps(progress, 5_000);
    expect(steps[0]).toEqual({ ...RFQ_STEPS[0], detail: "4.0 s" });
    expect(steps[1]).toEqual(RFQ_STEPS[1]);
  });

  it("marks the step it stopped at", () => {
    const progress = failRfqProgress(
      run([
        ["proved", 3_000],
        ["accepted", 3_200],
      ]),
      125_200,
    );
    const { steps, active, failed } = rfqProgressSteps(progress, 200_000);
    expect(failed).toBe(true);
    expect(active).toBe(2);
    expect(steps[2]).toEqual({
      title: "Maker signed its side",
      detail: "Stopped after 2 min 2 s",
    });
    expect(rfqProgressRunning(progress)).toBe(false);
    // Nothing moves a failed trade on.
    expect(advanceRfqProgress(progress, "maker-leg", {}, 130_000)).toBe(
      progress,
    );
  });
});

describe("the quote being taken", () => {
  it("is the quote with the trade's maker, validity and amount, from its round", () => {
    const progress = start();
    expect(takesQuote(progress, quote)).toBe(true);
    expect(
      takesQuote(progress, {
        ...quote,
        maker: MAKER.toUpperCase().replace("0X", "0x"),
      }),
    ).toBe(true);
    expect(takesQuote(progress, quote, REQUEST)).toBe(true);
    expect(takesQuote(progress, quote, `0x${"22".repeat(32)}`)).toBe(false);
    expect(takesQuote(progress, { ...quote, validUntil: 1_001 })).toBe(false);
    expect(takesQuote(progress, { ...quote, buyShares: 26n })).toBe(false);
    expect(takesQuote(undefined, quote)).toBe(false);
    // A trade that failed no longer holds its quote.
    expect(takesQuote(failRfqProgress(progress), quote)).toBe(false);
  });

  it("is kept in one store that only its own trade updates", () => {
    setRfqProgress(start());
    updateRfqProgress(`0x${"22".repeat(32)}`, () => undefined);
    expect(readRfqProgress()?.requestId).toBe(REQUEST);
    updateRfqProgress(REQUEST.toUpperCase().replace("0X", "0x"), (known) =>
      advanceRfqProgress(known, "proved", {}, 10),
    );
    expect(readRfqProgress()?.stage).toBe("proved");
    updateRfqProgress(REQUEST, () => undefined);
    expect(readRfqProgress()).toBeUndefined();
  });
});

describe("step times", () => {
  it("reads in tenths under ten seconds, then seconds and minutes", () => {
    expect(stepDurationText(420)).toBe("0.4 s");
    expect(stepDurationText(2_949)).toBe("2.9 s");
    expect(stepDurationText(14_400)).toBe("14 s");
    expect(stepDurationText(2_400, true)).toBe("2 s");
    expect(stepDurationText(65_000)).toBe("1 min 5 s");
    expect(stepDurationText(120_000)).toBe("2 min");
    expect(stepDurationText(-5)).toBe("0.0 s");
  });
});
