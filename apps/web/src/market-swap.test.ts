import { afterEach, describe, expect, it } from "vitest";
import type { IntentTerms } from "@seal-pool/sdk";
import {
  LIMIT_ORDER_NOTE,
  MARKET_SWAP_STEPS,
  ORDER_PRIVACY_NOTE,
  SWAP_ORDER_NOTE,
  countdownText,
  marketSwapAnnouncement,
  marketSwapOutcome,
  marketSwapPhase,
  marketSwapRunning,
  marketSwapSteps,
  marketSwapTitle,
  orderReviewNote,
  orderSchedule,
  readMarketSwap,
  setMarketSwap,
  showMarketSwap,
  startMarketSwap,
  updateMarketSwap,
  withSwapFill,
  withSwapListing,
  withSwapStatus,
  type MarketSwap,
} from "./market-swap";
import type { ActionReviewDetails } from "./components/FundsReview";
import { intentAmountAt } from "./use-intent-book";

const ID = `0x${"5a".repeat(32)}`;
const HASH = `0x${"ab".repeat(32)}`;
// Chain seconds: published at 1,000 s, the auction falls 1,020 → 1,080, it expires at 1,320.
const T = (seconds: number) => seconds * 1000;
const DAI = 10n ** 18n;
const terms: IntentTerms = {
  nonce: `0x${"01".repeat(32)}`,
  sellPosition: "0x0000000000000000000000000000000000000001",
  sellShares: 100_000000n,
  buyPosition: "0x0000000000000000000000000000000000000002",
  startAmount: 100n * DAI,
  endAmount: 99n * DAI,
  auctionStart: 1_020n,
  auctionEnd: 1_080n,
  expiresAt: 1_320n,
  receivePrecommitment: `0x${"01".repeat(32)}`,
};
describe("order timing", () => {
  it("shortens a Base market auction without changing its floor or expiry bucket", () => {
    const now = 1_000n;
    const base = { ...terms, ...orderSchedule(8453, true, true, now, 300) };
    const mainnet = orderSchedule(1, true, true, now, 300);
    expect(mainnet.auctionStart).toBe(1_020n);
    expect(mainnet.auctionEnd).toBe(1_080n);
    expect(orderSchedule(11155111, true, true, now, 300)).toEqual(mainnet);
    expect(base.expiresAt).toBe(mainnet.expiresAt);
    expect(base.auctionStart).toBe(1_008n);
    expect(base.auctionEnd).toBe(1_028n);
    expect(intentAmountAt(base, 1_008n)).toBe(terms.startAmount);
    expect(intentAmountAt(base, 1_018n)).toBe(
      (terms.startAmount + terms.endAmount) / 2n,
    );
    expect(intentAmountAt(base, 1_028n)).toBe(terms.endAmount);
    expect(intentAmountAt(base, base.expiresAt)).toBe(terms.endAmount);
  });

  it("keeps limit and fixed-price orders flat on Base", () => {
    for (const market of [false, true]) {
      const base = orderSchedule(8453, market, false, 1_000n, 300);
      expect(base).toEqual(orderSchedule(1, market, false, 1_000n, 300));
      expect(base.auctionStart).toBe(1_020n);
      expect(base.auctionEnd).toBe(base.auctionStart);
    }
  });
});

const swap = (overrides: Partial<MarketSwap> = {}): MarketSwap => ({
  ...startMarketSwap({
    id: ID,
    chainId: 11155111,
    terms,
    sell: {
      position: terms.sellPosition,
      symbol: "USDC",
      amount: "100",
    },
    buy: {
      position: terms.buyPosition,
      symbol: "DAI",
      decimals: 18,
    },
    provingAt: T(990),
    provedAt: T(994.1),
    publishedAt: T(994.7),
  }),
  ...overrides,
});
const details = (value: MarketSwap, now: number) =>
  marketSwapSteps(value, now).steps.map((step) => step.detail);

afterEach(() => setMarketSwap(undefined));

describe("a market swap's review", () => {
  it("says the trade comes from the pool, and that the crowd sets how well that hides you", () => {
    expect(SWAP_ORDER_NOTE).toContain(
      "published without your address or balance",
    );
    expect(LIMIT_ORDER_NOTE).toContain(
      "published without your address or balance",
    );
    expect(ORDER_PRIVACY_NOTE).toBe(
      "On chain, this trade comes from SEAL, not from you: nobody can see it was yours. Its amounts and timing are public, so how well that hides you depends on how many others use the pool.",
    );
    // Both reviews say it, on a line of its own.
    expect(orderReviewNote(true)).toBe(
      `${SWAP_ORDER_NOTE}\n${ORDER_PRIVACY_NOTE}`,
    );
    expect(orderReviewNote(false)).toBe(
      `${LIMIT_ORDER_NOTE}\n${ORDER_PRIVACY_NOTE}`,
    );
  });
});

describe("a market swap's steps", () => {
  it("lists five steps, from the proof to the balance", () => {
    expect(MARKET_SWAP_STEPS.map((step) => step.title)).toEqual([
      "Proof generated",
      "Published to solvers",
      "Auction",
      "Filled by a solver",
      "Private balance updated",
    ]);
    // Past tense only once done: the proof and the publishing say what they do while they run.
    expect(MARKET_SWAP_STEPS[0]).toEqual({
      title: "Proof generated",
      running: "Generating proof",
      waiting: "Generate proof",
    });
    expect(MARKET_SWAP_STEPS[1]).toMatchObject({
      running: "Publishing to solvers",
      waiting: "Publish to solvers",
    });
  });

  it("counts down to the minimum while the price falls", () => {
    const value = swap();
    // Before the auction opens the price holds at the quote.
    expect(marketSwapSteps(value, T(1_000))).toMatchObject({
      active: 2,
      failed: false,
      phase: "auction",
    });
    expect(details(value, T(1_000))).toEqual([
      "4.1 s",
      "0.6 s",
      "Now 100 DAI · 1:20 → minimum",
      undefined,
      undefined,
    ]);
    // Halfway down.
    expect(details(value, T(1_050))[2]).toBe("Now 99.5 DAI · 30 s → minimum");
    expect(marketSwapRunning(value, T(1_050))).toBe(true);
    expect(marketSwapTitle(value, T(1_050))).toBe("Swap in progress");
  });

  it("says when the relayer's order book lists it, and only then", () => {
    let value = swap();
    value = withSwapListing(value, { listed: new Set(["0xother"]) }, T(1_001));
    expect(value.listedAt).toBeUndefined();
    value = withSwapListing(value, { listed: new Set([ID]) }, T(1_002));
    expect(value.listedAt).toBe(T(1_002));
    expect(details(value, T(1_010))[1]).toBe(
      "In the relayer’s order book · 0.6 s",
    );
    // A later read doesn't move it.
    expect(withSwapListing(value, { listed: new Set([ID]) }, T(1_030))).toBe(
      value,
    );
  });

  it("waits at the minimum with a countdown to expiry", () => {
    const value = swap();
    expect(marketSwapSteps(value, T(1_080))).toMatchObject({
      active: 3,
      phase: "waiting",
    });
    expect(details(value, T(1_080))[2]).toBe("Reached your minimum");
    expect(details(value, T(1_080))[3]).toBe(
      "Waiting for a solver · expires in 4:00",
    );
    expect(details(value, T(1_107.4))[3]).toBe(
      "Waiting for a solver · expires in 3:33",
    );
    expect(details(value, T(1_300))[3]).toBe(
      "Waiting for a solver · expires in 20 s",
    );
  });

  it("is filled from the adapter's events, then in the balance from the sync's pool event", () => {
    let value = withSwapStatus(swap(), "filled", T(1_030));
    expect(value.filledAt).toBe(T(1_030));
    expect(marketSwapSteps(value, T(1_031))).toMatchObject({
      active: 4,
      phase: "filled",
    });
    expect(details(value, T(1_031)).slice(2)).toEqual([
      // Filled before the price reached the minimum.
      undefined,
      "After 35 s",
      "Updating your balance",
    ]);
    expect(marketSwapTitle(value, T(1_031))).toBe("Swap filled");
    expect(marketSwapRunning(value, T(1_031))).toBe(true);
    value = withSwapFill(value, {
      transactionHash: HASH,
      received: 99_640000000000000000n,
      at: T(1_028),
    });
    const settled = marketSwapSteps(value, T(1_040));
    expect(settled).toMatchObject({
      active: MARKET_SWAP_STEPS.length,
      failed: false,
      phase: "settled",
    });
    // The fill's own block time, when known.
    expect(settled.steps[3].detail).toBe("After 33 s");
    expect(settled.steps[4].detail).toBe("Received 99.64 DAI");
    expect(marketSwapRunning(value, T(1_040))).toBe(false);
    expect(marketSwapOutcome(value, T(1_040))).toBeUndefined();
  });

  it("never moves back once filled", () => {
    const filled = withSwapStatus(swap(), "filled", T(1_030));
    expect(withSwapStatus(filled, "open", T(1_031))).toBe(filled);
    expect(withSwapStatus(filled, "expired", T(1_400))).toBe(filled);
    const settled = withSwapFill(filled, { transactionHash: HASH });
    expect(
      withSwapFill(settled, { transactionHash: `0x${"cd".repeat(32)}` }),
    ).toBe(settled);
    // A late fill still wins over an expiry read before it.
    const late = withSwapStatus(
      withSwapStatus(swap(), "expired", T(1_330)),
      "filled",
      T(1_335),
    );
    expect(marketSwapPhase(late, T(1_336))).toBe("filled");
  });

  it("past its expiry, waits for the chain before calling it unfilled", () => {
    const value = swap();
    expect(marketSwapSteps(value, T(1_321))).toMatchObject({
      active: 3,
      failed: false,
      phase: "expiring",
    });
    expect(details(value, T(1_321))[3]).toBe("Expired · releasing your USDC");
    expect(marketSwapRunning(value, T(1_321))).toBe(true);
    expect(marketSwapOutcome(value, T(1_321))).toBeUndefined();
  });

  it("expired: the funds are back, with why, and the step is marked", () => {
    const value = withSwapStatus(swap(), "expired", T(1_330));
    expect(marketSwapSteps(value, T(1_331))).toMatchObject({
      active: 3,
      failed: true,
      phase: "expired",
    });
    expect(details(value, T(1_331)).slice(2)).toEqual([
      "Reached your minimum",
      "Not filled before it expired",
      undefined,
    ]);
    expect(marketSwapTitle(value, T(1_331))).toBe("Swap not filled");
    expect(marketSwapOutcome(value, T(1_331))).toEqual({
      text: "Not filled. Your USDC is back in your balance.",
      why: "No solver filled it at your minimum before it expired.",
    });
    expect(marketSwapRunning(value, T(1_331))).toBe(false);
  });

  it("says the relayer's book was unreachable when that is why", () => {
    let value = withSwapListing(swap(), { failed: true }, T(1_010));
    expect(value.bookUnreachable).toBe(true);
    value = withSwapStatus(value, "expired", T(1_330));
    expect(marketSwapOutcome(value, T(1_331))?.why).toBe(
      "The relayer’s order book wasn’t reachable while it was open.",
    );
    // Listed once: the book was reachable, so the usual why.
    const listed = withSwapStatus(
      withSwapListing(
        withSwapListing(swap(), { listed: new Set([ID]) }, T(1_002)),
        { failed: true },
        T(1_020),
      ),
      "expired",
      T(1_330),
    );
    expect(marketSwapOutcome(listed, T(1_331))?.why).toBe(
      "No solver filled it at your minimum before it expired.",
    );
  });

  it("says how it ended when cancelled or its funds went elsewhere", () => {
    const cancelled = withSwapStatus(swap(), "cancelled", T(1_100));
    expect(marketSwapSteps(cancelled, T(1_100))).toMatchObject({
      failed: true,
      phase: "closed",
    });
    expect(details(cancelled, T(1_100))[3]).toBe("Cancelled");
    expect(marketSwapOutcome(cancelled, T(1_100))).toEqual({
      text: "Cancelled. Your USDC is back in your balance.",
    });
    const withdrawn = withSwapStatus(swap(), "withdrawn", T(1_100));
    expect(details(withdrawn, T(1_100))[3]).toBe(
      "Its funds went to another action",
    );
    expect(marketSwapOutcome(withdrawn, T(1_100))?.text).toBe(
      "Not filled. Another action spent its funds first.",
    );
  });

  it("an order already at its minimum has no falling price", () => {
    const flat = swap({ terms: { ...terms, startAmount: terms.endAmount } });
    expect(details(flat, T(1_000))[2]).toBe("At your minimum, 99 DAI");
  });

  it("announces phases, never the countdown", () => {
    expect(marketSwapAnnouncement("waiting", "USDC")).toBe(
      "At your minimum. Waiting for a solver.",
    );
    expect(marketSwapAnnouncement("expired", "USDC")).toBe(
      "Not filled. Your USDC is back in your balance.",
    );
  });

  it("counts down in seconds, then minutes", () => {
    expect(countdownText(60_000)).toBe("1:00");
    expect(countdownText(59_100)).toBe("1:00");
    expect(countdownText(58_100)).toBe("59 s");
    expect(countdownText(42_000)).toBe("42 s");
    expect(countdownText(252_000)).toBe("4:12");
    expect(countdownText(-5)).toBe("0 s");
  });
});

describe("the swap the Swap page follows", () => {
  const review = { title: "Review swap" } as ActionReviewDetails;

  it("keeps the review it was confirmed from, for that swap only", () => {
    setMarketSwap(swap());
    expect(showMarketSwap("0xother", review)).toBeUndefined();
    expect(showMarketSwap(undefined, review)).toBeUndefined();
    expect(readMarketSwap()?.review).toBeUndefined();
    expect(showMarketSwap(ID.toUpperCase().replace("0X", "0x"), review)).toBe(
      ID,
    );
    expect(readMarketSwap()?.review).toBe(review);
  });

  it("updates only the swap it names", () => {
    setMarketSwap(swap());
    updateMarketSwap("0xother", (value) =>
      withSwapStatus(value, "filled", T(1_030)),
    );
    expect(readMarketSwap()?.status).toBe("open");
    updateMarketSwap(ID, (value) => withSwapStatus(value, "filled", T(1_030)));
    expect(readMarketSwap()?.status).toBe("filled");
  });
});
