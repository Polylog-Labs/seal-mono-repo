import { describe, expect, it } from "vitest";
import type { RelayBatchLive, RelayBatchState } from "@seal-pool/sdk/stark";
import { batchAdvice, batchQueueView, gasAboveMedian } from "./batch-advice";
import { gweiText } from "./gas-level";

const GWEI = 1_000_000_000n;
const NOW = 1_765_500_000;

/** The relayer's queue: `queued` others covering `coverageBps`, its gas, and its forecasts. */
function queue({
  queued = 0,
  coverageBps = 0,
  base = 10n * GWEI,
  median = (10n * GWEI) as bigint | null,
  forecast = [] as RelayBatchLive["forecast"],
  trigger = null as bigint | null,
} = {}): RelayBatchState {
  return {
    enabled: true,
    operations: ["transfer", "withdraw"],
    slots: 16,
    tiers: [4, 8, 16],
    defaultTier: 8,
    windows: [3600, 14400, 43200],
    marginBps: 1000,
    block: 1,
    updatedAt: NOW,
    queue: {
      queued,
      oldestWaitSeconds: queued ? 600 : null,
      coverageBps,
      triggerGasPriceWei: trigger,
      toFill: { 4: 0, 8: 3, 16: 11 },
      nextDeadline: queued ? NOW + 1800 : null,
    },
    inFlight: null,
    gas: {
      priceWei: base + base / 8n + GWEI,
      baseFeeWei: base,
      median30dWei: median,
      hours: median ? 720 : 0,
      since: median ? NOW - 30 * 86400 : null,
      source: "ethereum-mainnet",
    },
    forecast,
    history: {
      admitted24h: 0,
      settled24h: 0,
      batches24h: 0,
      medianWaitSeconds: null,
      lastSettledAt: null,
      aggregationSeconds: null,
    },
  };
}
const until = (deadline: number) => `t+${deadline - NOW}`;
const advise = (
  state: RelayBatchState | undefined,
  { tier = 8, window = 3600, saving = 85 } = {},
) =>
  batchAdvice({
    state,
    tier: tier as 8,
    window: window as 3600,
    now: NOW,
    directFee: "0.40 USDC",
    saving,
    until,
  });

describe("the review's recommendation", () => {
  it("is Batched when the forecast for the tier and wait gives even odds", () => {
    const state = queue({
      queued: 5,
      forecast: [
        { tier: 8, window: 43200, etaSeconds: 5400, probability: 0.82 },
        { tier: 8, window: 3600, etaSeconds: 2400, probability: 0.3 },
      ],
    });
    expect(advise(state, { window: 43200 })).toEqual({
      pick: "batch",
      why: "likely",
      text: [
        "5 others are waiting.",
        "Likely included within about 2 h (by t+43200 at the latest).",
        "Save about 85%.",
      ],
    });
    // The same queue at 1 hour: odds too low, nothing else says it is likely.
    expect(advise(state, { window: 3600 })?.pick).toBe("direct");
    // Exactly even odds count.
    expect(
      advise(
        queue({
          forecast: [
            { tier: 16, window: 3600, etaSeconds: null, probability: 0.5 },
          ],
        }),
        { tier: 16 },
      ),
    ).toEqual({
      pick: "batch",
      why: "likely",
      text: [
        "No one else is waiting yet, but batches form often.",
        "Likely included by t+3600 at the latest.",
        "Save about 85%.",
      ],
    });
  });

  it("is Batched when 4 or more wait and their fees cover half the batch", () => {
    expect(advise(queue({ queued: 4, coverageBps: 5000 }))?.pick).toBe("batch");
    expect(
      advise(queue({ queued: 4, coverageBps: 5000 }), { saving: 0 })?.text,
    ).toEqual([
      "4 others are waiting.",
      "Likely included by t+3600 at the latest.",
    ]);
    expect(advise(queue({ queued: 3, coverageBps: 9000 }))?.pick).toBe(
      "direct",
    );
    expect(advise(queue({ queued: 9, coverageBps: 4999 }))?.pick).toBe(
      "direct",
    );
  });

  it("is Send now when no one waits and gas is near its median", () => {
    expect(advise(queue())).toEqual({
      pick: "direct",
      why: "quiet",
      text: [
        "No one else is waiting.",
        "A batch may not form in time; settling now costs 0.40 USDC.",
      ],
    });
    expect(advise(queue({ queued: 1 }))?.text[0]).toBe(
      "Only 1 other is waiting.",
    );
    expect(advise(queue({ queued: 2, coverageBps: 3000 }))?.text[0]).toBe(
      "Only 2 others are waiting.",
    );
    // Exactly 120% of the median is not high; nor is a relayer with no median yet.
    expect(advise(queue({ base: 12n * GWEI }))?.why).toBe("quiet");
    expect(advise(queue({ base: 50n * GWEI, median: null }))?.why).toBe(
      "quiet",
    );
  });

  it("says gas is high when it is over 20% above its median, and still sends now", () => {
    expect(advise(queue({ base: 13n * GWEI }))).toEqual({
      pick: "direct",
      why: "gas-high",
      text: [
        "No one else is waiting.",
        "Gas is 30% above its 30-day median, so waiting may find a cheaper batch.",
        "A batch may not form in time; settling now costs 0.40 USDC.",
      ],
    });
    // A likely batch is still recommended when gas is high.
    expect(
      advise(queue({ base: 13n * GWEI, queued: 6, coverageBps: 8000 }))?.pick,
    ).toBe("batch");
  });

  it("says nothing without a queue, or with the route off", () => {
    expect(advise(undefined)).toBeUndefined();
    expect(advise({ enabled: false, reason: "disabled" })).toBeUndefined();
  });

  it("judges the next base fee against the median of base fees", () => {
    const gas = (queue({ base: 12n * GWEI + 1n }) as RelayBatchLive).gas;
    expect(gasAboveMedian(gas)).toBe(20);
    expect(gasAboveMedian({ ...gas, median30dWei: 0n })).toBeUndefined();
    expect(gasAboveMedian(undefined)).toBeUndefined();
  });
});

describe("a waiting slot's queue in Activity", () => {
  it("shows the other proofs, its coverage, the gas that starts it, its ETA and time left", () => {
    const state = queue({
      queued: 5,
      coverageBps: 6200,
      trigger: 8_400_000_000n,
      forecast: [
        { tier: 16, window: 14400, etaSeconds: 3000, probability: 0.6 },
        { tier: 8, window: 14400, etaSeconds: 1500, probability: 0.9 },
      ],
    });
    expect(
      batchQueueView({
        state,
        deadline: NOW + 3000,
        tier: 16,
        window: 14400,
        now: NOW,
        gwei: gweiText,
      }),
    ).toEqual({
      others: 4,
      coveredPercent: 62,
      triggerGwei: "8.4",
      etaSeconds: 3000,
      leftSeconds: 3000,
    });
    // A label saved before tiers reads the relayer's default tier.
    expect(
      batchQueueView({
        state,
        deadline: NOW - 5,
        now: NOW,
        gwei: gweiText,
      }),
    ).toEqual({
      others: 4,
      coveredPercent: 62,
      triggerGwei: "8.4",
      etaSeconds: 1500,
      leftSeconds: 0,
    });
    expect(
      batchQueueView({
        state: queue({ coverageBps: 25_000 }),
        deadline: NOW,
        now: NOW,
        gwei: gweiText,
      })?.coveredPercent,
    ).toBe(100);
    // Without the relayer's queue it still says when it times out.
    expect(
      batchQueueView({
        state: { enabled: false },
        deadline: NOW + 60,
        now: NOW,
        gwei: gweiText,
      }),
    ).toEqual({ leftSeconds: 60 });
  });

  it("counts a batch at most the relayer's slots, and a batch under way by its own size", () => {
    expect(
      batchQueueView({
        state: queue({ queued: 40 }),
        deadline: NOW,
        now: NOW,
        gwei: gweiText,
      })?.others,
    ).toBe(15);
    expect(
      batchQueueView({
        state: queue({ queued: 1 }),
        deadline: NOW,
        now: NOW,
        gwei: gweiText,
      })?.others,
    ).toBe(0);
    const flying = queue({ queued: 3 });
    if (!flying.enabled) throw new Error("live");
    const under = {
      ...flying,
      inFlight: {
        stage: "aggregating" as const,
        slots: 6,
        startedAt: NOW - 30,
        etaSeconds: 120,
      },
    };
    expect(
      batchQueueView({
        state: under,
        stage: "under-way",
        deadline: NOW + 600,
        now: NOW,
        gwei: gweiText,
      }),
    ).toEqual({ others: 5, etaSeconds: 120, leftSeconds: 600 });
    // No batch in flight to read yet: only its timeout.
    expect(
      batchQueueView({
        state: flying,
        stage: "under-way",
        deadline: NOW + 600,
        now: NOW,
        gwei: gweiText,
      }),
    ).toEqual({ leftSeconds: 600 });
  });
});
