import { describe, expect, it } from "vitest";
import { Interface } from "ethers";
import {
  INTENT_ADAPTER_ABI,
  intentAmountAt,
  type IntentTerms,
} from "@seal-pool/sdk";
import {
  boughtFee,
  limitReceive,
  marketReceive,
  netAfterFees,
  quoteNet,
  rfqReceive,
  type TradeFee,
} from "./trade-receive";
import { orderTerms, receiveTerms } from "./order-terms";
import { marketAuctionStart } from "./position-swap-quote";
import { intentSwap, tradeSwap } from "./activity-swaps";
import type { DetailFormat, OwnIntent, OwnLeg } from "./activity-detail";
import { formatSwapAmount } from "./swap-amount";
import { positionSharesText } from "./token-amount";
import type { Activity } from "./types";

const USDC = { symbol: "USDC", decimals: 6 };
const USDT = { symbol: "USDT", decimals: 6 };
const DAI = { symbol: "DAI", decimals: 18 };
const WETH = { symbol: "WETH", decimals: 18 };
/** Rows as "label value". */
const rows = (terms: { label: string; value: unknown }[]) =>
  terms.map((term) => `${term.label} ${String(term.value)}`);
const fee = (over: Partial<TradeFee>): TradeFee => ({
  label: "Relayer fee",
  amount: 0n,
  side: "sell",
  ...USDC,
  ...over,
});

describe("what a trade puts in the balance, after every fee", () => {
  it("takes only the fees charged in the bought token off what is received", () => {
    const gross = 1_000_000n;
    expect(netAfterFees(gross, [])).toBe(gross);
    // A fee in the sold token is paid on top of the sale: nothing comes off.
    expect(netAfterFees(gross, [fee({ amount: 420_000n })])).toBe(gross);
    // One in the bought token comes off, whole.
    expect(
      netAfterFees(gross, [
        fee({ amount: 1_234n, side: "buy", ...USDT }),
        fee({ label: "Solver gas", amount: 66n, side: "buy", ...USDT }),
      ]),
    ).toBe(998_700n);
    // Never below nothing.
    expect(netAfterFees(5n, [fee({ amount: 6n, side: "buy" })])).toBe(0n);
  });

  describe("a private quote", () => {
    const offer = {
      buyPosition: "0xbuy",
      buyShares: 25n * 10n ** 21n,
      buyAssets: 25n * 10n ** 15n,
      feeShares: 420_000n * 10n ** 6n,
    };
    const tokens = { sell: { ...USDC, fee: 420_000n }, buy: WETH };

    it("receives the maker's quote exactly when the relayer is paid in the sold token", () => {
      const receive = rfqReceive(offer, tokens);
      expect(receive).toMatchObject({
        route: "rfq",
        gross: offer.buyAssets,
        net: offer.buyAssets,
        exact: true,
      });
      expect(receive.fees).toEqual([
        {
          label: "Relayer fee",
          amount: 420_000n,
          side: "sell",
          symbol: "USDC",
          decimals: 6,
        },
      ]);
      expect(quoteNet(offer)).toBe(offer.buyAssets);
      // The sold position named as the fee's is the same as none named.
      expect(quoteNet({ ...offer, feePosition: "0xsell" })).toBe(
        offer.buyAssets,
      );
      expect(rows(receiveTerms(receive, WETH))).toEqual([
        "Maker pays 0.025 WETH",
        "Relayer fee 0.42 USDC · on top of your sale",
        "You receive exactly 0.025 WETH",
      ]);
    });

    it("says None when no relayer is paid", () => {
      const receive = rfqReceive({ ...offer, feeShares: 0n }, tokens);
      expect(receive.net).toBe(offer.buyAssets);
      expect(rows(receiveTerms(receive, WETH))[1]).toBe("Relayer fee None");
    });

    it("takes a fee paid from the bought position off, rounded up, so what is received rounds down", () => {
      // One share less than a whole unit's worth of fee: its value rounds up to the unit.
      const paidFromIt = {
        ...offer,
        feePosition: "0xBUY",
        feeShares: 420n * 10n ** 18n - 1n,
      };
      expect(boughtFee(paidFromIt)).toBe(420n * 10n ** 12n);
      const receive = rfqReceive(paidFromIt, tokens);
      expect(receive.net).toBe(25n * 10n ** 15n - 420n * 10n ** 12n);
      expect(receive.net).toBe(quoteNet(paidFromIt));
      expect(rows(receiveTerms(receive, WETH))).toEqual([
        "Maker pays 0.025 WETH",
        "Relayer fee −0.00042 WETH",
        "You receive exactly 0.02458 WETH",
      ]);
      // Never more fee than the note.
      expect(quoteNet({ ...paidFromIt, feeShares: offer.buyShares * 2n })).toBe(
        0n,
      );
    });

    it("shows what is received to the nearest and fees rounded up, every digit in the tooltip", () => {
      const odd = {
        ...offer,
        buyAssets: 24_999_999_999_999_999n,
        feePosition: "0xbuy",
        feeShares: 1n,
      };
      const terms = receiveTerms(rfqReceive(odd, tokens), WETH);
      // 1 share at the quote's price is a fraction of a wei: one wei, rounded up.
      expect(terms[1].value).toBe("−< 0.000001 WETH");
      expect(terms[1].title).toMatch(
        /^0\.000000000000000001 WETH, charged in WETH/,
      );
      expect(terms[2].value).toBe("0.025 WETH");
      expect(terms[2].title).toMatch(/^0\.024999999999999998 WETH\. /);
    });
  });

  describe("a market swap", () => {
    // 100 USDT into DAI: the market pays 99.9 DAI, a fill's gas costs 0.25 DAI.
    const quote = 99_900000000000000000n;
    const gas = 250000000000000000n;
    const minimum = (quote * 9950n) / 10000n;

    it("expects the quote less the solver's gas, and guarantees the minimum", () => {
      const receive = marketReceive({
        quote,
        minimum,
        feeBps: 0,
        solverGas: gas,
        buy: DAI,
      });
      expect(receive.expected).toBe(quote - gas);
      expect(receive.start).toBe(quote - gas);
      expect(receive.net).toBe(minimum);
      expect(receive.exact).toBe(false);
      expect(netAfterFees(quote, receive.fees)).toBe(receive.expected);
      expect(rows(receiveTerms(receive, DAI))).toEqual([
        "Market quote 99.9 DAI",
        "Solver gas −0.25 DAI",
        "Expected 99.65 DAI",
        "You receive at least 99.4 DAI",
      ]);
    });

    it("names a protocol fee above 0, its opening's rounding with it, never as received", () => {
      const receive = marketReceive({
        quote,
        minimum,
        feeBps: 15,
        solverGas: gas,
        buy: DAI,
        relayFee: { ...USDT },
      });
      const opening = marketAuctionStart(quote, 15, gas);
      expect(receive.start).toBe(opening);
      expect(receive.expected).toBe(opening);
      const protocol = receive.fees.find((f) => f.label === "Protocol fee")!;
      expect(protocol.amount).toBe(quote - gas - opening);
      expect(netAfterFees(quote, receive.fees)).toBe(opening);
      // A solver paying the opening, the adapter's fee on it (rounded down, as `owed` is) and its
      // gas never pays more than the quote.
      expect(opening + (opening * 15n) / 10_000n + gas).toBeLessThanOrEqual(
        quote,
      );
      const terms = rows(receiveTerms(receive, DAI));
      expect(terms).toEqual([
        "Market quote 99.9 DAI",
        "Solver gas −0.25 DAI",
        `Protocol fee −${formatSwapAmount(quote - gas - opening, 18, "DAI", "up")} DAI`,
        "Relayer fee None",
        `Expected ${formatSwapAmount(opening, 18, "DAI", "nearest")} DAI`,
        "You receive at least 99.4 DAI",
      ]);
    });

    it("opens at the minimum when the fees leave less, and says gas it couldn't price", () => {
      const tight = marketReceive({
        quote,
        minimum: quote - 1n,
        feeBps: 0,
        solverGas: gas,
        buy: DAI,
      });
      expect(tight.start).toBe(quote - 1n);
      expect(tight.expected).toBeUndefined();
      const unpriced = marketReceive({ quote, minimum, feeBps: 0, buy: DAI });
      expect(unpriced.expected).toBe(quote);
      expect(rows(receiveTerms(unpriced, DAI))[1]).toBe(
        "Solver gas Not priced",
      );
      // A minimum entered by hand: no quote, so no arithmetic to show above it.
      const manual = marketReceive({ minimum, feeBps: 0, buy: DAI });
      expect(manual.start).toBe(minimum);
      expect(rows(receiveTerms(manual, DAI))).toEqual([
        "You receive at least 99.4 DAI",
      ]);
    });

    it("lists its terms with the arithmetic first, and its gas once", () => {
      const receive = marketReceive({
        quote,
        minimum,
        feeBps: 0,
        solverGas: gas,
        buy: DAI,
        relayFee: { ...USDT },
      });
      const terms = orderTerms({
        ...DAI,
        receive,
        auctionSeconds: 60,
        expiresAt: Date.UTC(2026, 10, 28, 12, 5),
        now: Date.UTC(2026, 10, 28, 12),
        network: { label: "Network gas", value: "Paid by the solver" },
      });
      expect(terms.map((t) => t.label)).toEqual([
        "Market quote",
        "Solver gas",
        "Relayer fee",
        "Expected",
        "You receive at least",
        "Auction",
        "Fill",
        "Expires",
      ]);
      expect(terms.filter((t) => t.emphasis).map((t) => t.label)).toEqual([
        "You receive at least",
      ]);
    });
  });

  it("shows a split's fee as the relayer's, on top of the sale, and says what it pays for", () => {
    const receive = marketReceive({
      quote: 999_370_000n,
      minimum: 998_000_000n,
      feeBps: 0,
      solverGas: 120_000n,
      buy: USDT,
      relayFee: { ...USDC, amount: 278_123n },
    });
    // Paid in USDC on top of the sale: nothing comes off what is received.
    expect(receive.start).toBe(999_250_000n);
    const terms = receiveTerms(receive, USDT);
    expect(rows(terms)).toEqual([
      "Market quote 999.37 USDT",
      "Solver gas −0.12 USDT",
      "Relayer fee 0.279 USDC · on top of your sale",
      "Expected 999.25 USDT",
      "You receive at least 998 USDT",
    ]);
    expect(terms[2].title).toBe(
      "0.278123 USDC, charged in USDC: paid from your USDC on top of what you sell. Nothing comes out of what you receive.",
    );
  });

  describe("a limit order", () => {
    it("receives exactly its amount; a split's relay fee is paid in the sold token", () => {
      const receive = limitReceive({
        amount: 100_100000n,
        relayFee: { ...USDC, amount: 50_000n },
      });
      expect(receive).toMatchObject({
        route: "limit",
        net: 100_100000n,
        start: 100_100000n,
        exact: true,
      });
      const terms = orderTerms({
        ...USDT,
        receive,
        auctionSeconds: 60,
        expiresAt: Date.UTC(2026, 10, 28, 13),
        now: Date.UTC(2026, 10, 28, 12),
        network: {
          label: "Network gas",
          value: "Paid by the relayer and the solver",
        },
      });
      expect(rows(terms)).toEqual([
        "At your limit 100.1 USDT",
        "Relayer fee 0.05 USDC · on top of your sale",
        "You receive exactly 100.1 USDT",
        "Fill Whole order, any solver",
        expect.stringMatching(/^Expires /),
        "Network gas Paid by the relayer and the solver",
      ]);
      expect(
        rows(
          receiveTerms(
            limitReceive({ amount: 9_900000n, relayFee: USDC }),
            USDT,
          ),
        ),
      ).toEqual([
        "At your limit 9.9 USDT",
        "Relayer fee None",
        "You receive exactly 9.9 USDT",
      ]);
    });
  });
});

/**
 * Before the trade and after it, the same quantity: what the review says lands (`receiveTerms`)
 * and what Activity says was received (`activity-swaps.ts`), from the fill's own record. A market
 * swap's fill credits `amountAt(terms, fill time)`, read from the adapter's `IntentFilled`; a
 * private quote's, the maker's note, read from this account's leg or the record saved when it
 * settled. Formatted as the app formats each.
 */
describe("the received amount, before and after the trade", () => {
  const sellId = "0x00000000000000000000000000000000000000c1";
  const buyId = "0x00000000000000000000000000000000000000d1";
  const tokens: Record<string, { symbol: string; decimals: number }> = {
    [sellId]: USDC,
    [buyId]: DAI,
  };
  const p = (id: string) => ({ ...tokens[id.toLowerCase()], mode: "idle" });
  // As PositionApp's Activity format: assets as every amount shows, shares at an idle position's rate.
  const format: DetailFormat = {
    shares: (id, shares, rounding) =>
      positionSharesText(p(id), shares, undefined, rounding),
    assets: (id, units, rounding) =>
      `${formatSwapAmount(units, p(id).decimals, p(id).symbol, rounding)} ${p(id).symbol}`,
    token: (id) => tokens[id.toLowerCase()],
    shareUnits: (_, shares) => shares / 10n ** 6n,
    position: (id) => p(id).symbol,
    mode: () => "idle",
    date: (ms) => new Date(ms).toISOString(),
    now: Date.UTC(2026, 10, 28, 12),
  };
  const reviewed = (
    terms: { label: string; value: unknown }[],
    label: string,
  ) => String(terms.find((t) => t.label === label)?.value);

  it("a market swap's fill credits at least the reviewed minimum, at most the expected, by the same formula", () => {
    const quote = 99_900000000000000000n;
    const feeBps = 15;
    const receive = marketReceive({
      quote,
      minimum: (quote * 9950n) / 10000n,
      feeBps,
      solverGas: 250000000000000000n,
      buy: DAI,
    });
    const shown = receiveTerms(receive, DAI);
    // The intent the review places: its opening and its floor.
    const terms: IntentTerms = {
      nonce: `0x${"01".repeat(32)}`,
      sellPosition: sellId,
      sellShares: 100n * 10n ** 12n,
      buyPosition: buyId,
      startAmount: receive.start,
      endAmount: receive.net,
      auctionStart: 1_000n,
      auctionEnd: 1_060n,
      expiresAt: 1_300n,
      receivePrecommitment: `0x${"01".repeat(32)}`,
    };
    const adapter = new Interface(INTENT_ADAPTER_ABI);
    for (const at of [990n, 1_000n, 1_001n, 1_030n, 1_059n, 1_060n, 1_200n]) {
      // What the adapter credits, and the `IntentFilled` it emits: its fee on top of the credit.
      const credit = intentAmountAt(terms, at);
      const { topics, data } = adapter.encodeEventLog(
        adapter.getEvent("IntentFilled")!,
        [
          `0x${"aa".repeat(32)}`,
          `0x${"bb".repeat(20)}`,
          buyId,
          sellId,
          100_000000n,
          credit,
          (credit * BigInt(feeBps)) / 10_000n,
          credit * 10n ** 6n,
          `0x${"09".repeat(32)}`,
        ],
      );
      // Parsed as `wallet.intents()` reads it.
      const args = adapter.parseLog({ topics, data })!.args;
      const intent: OwnIntent = {
        id: `0x${"aa".repeat(32)}`,
        status: "filled",
        terms,
        fill: {
          transactionHash: `0x${"cc".repeat(32)}`,
          sellAmount: BigInt(args.sellAmount),
          credit: BigInt(args.credit),
        },
      };
      const swap = intentSwap(intent, { format });
      expect(swap.bought.state).toBe("received");
      // Never below what the review promised, never above what it expected.
      expect(BigInt(args.credit)).toBeGreaterThanOrEqual(receive.net);
      expect(BigInt(args.credit)).toBeLessThanOrEqual(receive.expected!);
      expect(swap.bought.text).toBe(
        `${formatSwapAmount(BigInt(args.credit), 18, "DAI", "nearest")} DAI`,
      );
      // At the opening, exactly the expected amount; once the auction ends, exactly the minimum.
      if (at <= terms.auctionStart)
        expect(swap.bought.text).toBe(reviewed(shown, "Expected"));
      // The minimum shows rounded down, what was received to the nearest: never below it.
      if (at >= terms.auctionEnd) {
        expect(reviewed(shown, "You receive at least")).toBe("99.4 DAI");
        expect(swap.bought.text).toBe("99.401 DAI");
      }
    }
  });

  it("a private quote's settled note is exactly the reviewed amount, from its leg or its record", () => {
    const buyShares = 99_690_812_345_678_901_234n;
    const offer = {
      buyPosition: buyId,
      buyShares,
      // An idle position's shares are its token units, one for one (`SealPool`).
      buyAssets: buyShares,
      feeShares: 692_210n * 10n ** 6n,
      feePosition: sellId,
    };
    const receive = rfqReceive(offer, {
      sell: { ...USDC, fee: 692_210n },
      buy: DAI,
    });
    const exactly = reviewed(receiveTerms(receive, DAI), "You receive exactly");
    expect(exactly).toBe("99.691 DAI");
    // The leg the maker paid: the note of `buyShares`.
    const leg: OwnLeg = {
      role: "taker",
      pays: 1n,
      receives: { position: buyId, shares: buyShares, commitment: 2n },
      sold: { position: sellId, shares: 100n * 10n ** 12n },
    };
    expect(tradeSwap({ format }, undefined, leg).bought).toMatchObject({
      state: "received",
      text: exactly,
    });
    // The record saved when it settled names what the review said it received.
    const record = {
      kind: "swap",
      swapRoute: "rfq",
      token: "USDC",
      detail: "100 USDC",
      received: `${formatSwapAmount(receive.net, 18, "DAI", "nearest")} DAI`,
      timestamp: format.now,
      txHash: `0x${"dd".repeat(32)}`,
    } as unknown as Activity;
    expect(tradeSwap({ format }, record).bought.text).toBe(exactly);
  });
});
