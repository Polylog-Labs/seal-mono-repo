import { validateConfig } from "../config";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import type { ListedMaker } from "../rfq-route";
import mock from "../../test-support/sepolia-config.json" with { type: "json" };
import { PositionSwapTicket, type TicketMode } from "./PositionSwapTicket";
import {
  DarkPoolQuotes,
  MakerFailedNotice,
  RUN_A_MAKER_URL,
  darkPoolCheck,
  darkPoolReview,
  type DarkPoolSlippage,
  type DarkPoolView,
} from "./RfqRoute";
import { listingSize, makerChoiceLabel, refusalText } from "./rfq/maker-terms";
import type { ActionReviewDetails } from "./FundsReview";
import {
  RFQ_STAGE_TEXT,
  type MakerOffer,
  type RfqReference,
} from "../rfq-route";
import {
  advanceRfqProgress,
  failRfqProgress,
  setRfqProgress,
  startRfqProgress,
} from "../rfq-progress";
import { RfqSteps } from "./RfqSteps";
import { rfqReceive } from "../trade-receive";
import type { TokenSymbol } from "../types";

const config = validateConfig(mock);
const positions = config.walletDeployment!.positions;
const sell = positions.find((p) => p.symbol === "USDC" && p.mode === "idle")!;
const buy = positions.find((p) => p.symbol === "WETH" && p.mode === "idle")!;
const MAKER = "0xc6f4d586cc41bbd3726bf0543ddfbcb76d9a0c51";
const OTHER = "0x0b0B1234567890abcdef1234567890ABCDEF0b0B";
const now = () => Math.floor(Date.now() / 1000);

const listing = (
  maker: string,
  pairs: [string, string][],
  minShares: bigint,
  maxShares: bigint,
): ListedMaker => ({
  maker,
  pairs: pairs.map(([sellPosition, buyPosition]) => ({
    sellPosition,
    buyPosition,
  })),
  minShares,
  maxShares,
});
// The Sepolia test maker: USDC ↔ WETH, from 1 USDC, any size.
const makers = [
  listing(
    MAKER,
    [
      [sell.id, buy.id],
      [buy.id, sell.id],
    ],
    10n ** BigInt(sell.decimals),
    25n * 10n ** 23n,
  ),
];
const offer = (over: Partial<MakerOffer> = {}): MakerOffer => ({
  maker: MAKER,
  buyPosition: buy.id,
  buyShares: 25n * 10n ** 21n,
  buyAssets: 25n * 10n ** 15n,
  feeShares: 420_000n * 10n ** 6n,
  validUntil: now() + 105,
  ...over,
});
const view = (over: Partial<DarkPoolView> = {}): DarkPoolView => ({
  loaded: true,
  makers,
  account: true,
  asking: false,
  pick: () => {},
  askAgain: () => {},
  openMakers: () => {},
  useSwap: () => {},
  fee: () => "0.42 USDC",
  ...over,
});
const quotes = (
  value: DarkPoolView,
  amount = 100_000000n,
  size?: { text: string; rounded: boolean },
  slippage?: DarkPoolSlippage,
  renewals?: number,
) =>
  renderToStaticMarkup(
    <DarkPoolQuotes
      view={value}
      positions={positions}
      sell={sell}
      buy={buy}
      buyPositions={[buy.id]}
      amount={amount}
      size={size}
      slippage={slippage}
      renewals={renewals}
    />,
  );
const quoted = (offers: MakerOffer[], reference?: RfqReference) =>
  ({
    phase: "quoted",
    round: {},
    relayQuote: {},
    offers,
    reference,
  }) as unknown as DarkPoolView["result"];
/** The market quote on Swap for the asked size, in thousandths of a WETH. */
const market = (thousandths: number): RfqReference => ({
  source: "market",
  amount: BigInt(Math.round(thousandths * 1000)) * 10n ** 12n,
});
const halfPercent: DarkPoolSlippage = { bps: 50, edit: () => {}, market: true };

describe("maker listings", () => {
  it("describes choices and listings plainly", () => {
    expect(makerChoiceLabel({ kind: "all" })).toBe("All makers");
    expect(
      makerChoiceLabel({
        kind: "one",
        maker: "0x1234567890abcdef1234567890abcdef12345678",
      }),
    ).toBe("0x1234…5678");
    expect(makerChoiceLabel({ kind: "list", makers: ["0x1"] })).toBe("1 maker");
    expect(refusalText(0)).toBe("No refusals");
    expect(refusalText(1)).toBe("1 refusal");
    expect(refusalText(3)).toBe("3 refusals · skipped");
  });

  it("shows each listing's bounds in the sold token", () => {
    const usdc = { symbol: "USDC", decimals: 6 };
    const weth = { symbol: "WETH", decimals: 18 };
    expect(listingSize({ minShares: 1n, maxShares: 10n ** 30n }, usdc)).toBe(
      "Any size",
    );
    expect(
      listingSize({ minShares: 10n ** 12n, maxShares: 10n ** 30n }, usdc),
    ).toBe("From 1 USDC");
    expect(
      listingSize({ minShares: 1n, maxShares: 5000n * 10n ** 12n }, usdc),
    ).toBe("Up to 5,000 USDC");
    expect(
      listingSize(
        { minShares: 10n * 10n ** 12n, maxShares: 5000n * 10n ** 12n },
        usdc,
      ),
    ).toBe("10 – 5,000 USDC");
    // The test maker's listing, read for WETH sold.
    expect(
      listingSize({ minShares: 10n ** 12n, maxShares: 25n * 10n ** 23n }, weth),
    ).toBe("Up to 2.5 WETH");
  });
});

describe("the private quotes", () => {
  it("lists each quote with its amount, maker, countdown and relay fee", () => {
    const html = quotes(
      view({
        result: quoted([
          offer(),
          offer({ maker: OTHER, buyAssets: 24n * 10n ** 15n }),
        ]),
        selected: offer(),
      }),
    );
    expect(html).toContain("2 quotes");
    expect(html).toContain("0.025 WETH");
    expect(html).toContain("0.024 WETH");
    expect(html).toContain("0xc6f4…0c51");
    expect(html).toContain("Fee 0.42 USDC");
    expect(html).toMatch(/aria-label="Quote valid for">1:[23]\d</);
    expect(html).toContain(">Best<");
    // The best is preselected.
    expect(html).toMatch(
      /is-picked"><label><input type="radio"[^>]*checked=""/,
    );
    // And the listing's bounds, with the way to the dock's maker list.
    expect(html).toContain("1 maker listed");
    expect(html).toContain("From 1 USDC");
    expect(html).toContain(">Makers<");
  });

  it("says plainly when no maker can fill, and offers Swap", () => {
    const html = quotes(view({ result: { phase: "none", why: "large" } }));
    expect(html).toContain('role="alert"');
    expect(html).toContain(
      "Insufficient maker liquidity for this size. Try a smaller amount, or use Swap.",
    );
    expect(html).toContain(">Use Swap<");
    // Bounds don't change by asking again.
    expect(html).not.toContain("Ask again");
    const timeout = quotes(
      view({ result: { phase: "none", why: "unanswered" } }),
    );
    expect(timeout).toContain("Insufficient maker liquidity for this size.");
    expect(timeout).toContain("Ask again");
    // Without Swap on this deployment, no button that leads nowhere.
    expect(
      quotes(
        view({ result: { phase: "none", why: "large" }, useSwap: undefined }),
      ),
    ).not.toContain("Use Swap");
  });

  it("asks, waits for an account, and marks expired quotes", () => {
    expect(quotes(view({ asking: true }))).toContain(
      "Asking makers for quotes…",
    );
    expect(quotes(view({ account: false }))).toContain(
      "Open your account to ask makers for quotes.",
    );
    // No amount yet: only the makers and their bounds.
    expect(quotes(view({ asking: true }), 0n)).not.toContain("Asking");
    const expired = offer({ validUntil: now() - 1 });
    const html = quotes(view({ result: quoted([expired]), selected: expired }));
    expect(html).toContain("Expired");
    expect(html).toContain("These quotes expired. Ask again for new ones.");
  });

  it("holds a quote being taken as accepted, never expired, and only that one", () => {
    const REQUEST = `0x${"11".repeat(32)}`;
    const taken = offer({ validUntil: now() - 1 });
    const other = offer({ maker: OTHER, validUntil: now() - 1 });
    const round = (offers: MakerOffer[]) =>
      ({
        phase: "quoted",
        round: { request: { id: REQUEST } },
        relayQuote: {},
        offers,
      }) as unknown as DarkPoolView["result"];
    setRfqProgress(
      startRfqProgress({ ...taken, requestId: REQUEST, chainId: 11155111 }),
    );
    let html = quotes(view({ result: round([taken, other]), selected: taken }));
    expect(html).toContain("Accepted");
    // The other quote nobody took still runs out.
    expect(html).toContain("Expired");
    expect(html).not.toContain("These quotes expired");
    // A trade from another round takes none of these quotes.
    setRfqProgress(
      startRfqProgress({
        ...taken,
        requestId: `0x${"22".repeat(32)}`,
        chainId: 1,
      }),
    );
    html = quotes(view({ result: round([taken]), selected: taken }));
    expect(html).not.toContain("Accepted");
    expect(html).toContain("These quotes expired. Ask again for new ones.");
  });

  it("sends nothing before Get best quote, and says what will be asked", () => {
    const idle = quotes(view(), 1234_560000n, {
      text: "1,200 USDC",
      rounded: true,
    });
    expect(idle).toContain(
      "Get best quote asks up to 3 makers, picked at random, for 1,200 USDC, and takes the best quote within your max slippage. Sizes are rounded down to two significant figures, so your exact amount isn’t shared. Nothing is sent before you ask.",
    );
    // Neither quotes nor a request in flight.
    expect(idle).not.toContain("Asking makers");
    expect(idle).not.toMatch(/\d quotes?</);
    const exact = quotes(view(), 100_000000n, {
      text: "100 USDC",
      rounded: false,
    });
    expect(exact).toContain(
      "for 100 USDC, and takes the best quote within your max slippage. Nothing is sent before you ask.",
    );
    expect(exact).not.toContain("rounded");
  });

  it("says what max slippage is measured against, before and after asking", () => {
    const before = quotes(view(), 100_000000n, undefined, halfPercent);
    expect(before).toContain(">Max slippage<");
    expect(before).toContain('aria-label="Max slippage 0.5%. Change">0.5%<');
    expect(before).toContain(
      "Measured against the market quote on Swap for the same size, or the best maker quote if the market has none.",
    );
    expect(
      quotes(view(), 100_000000n, undefined, { ...halfPercent, market: false }),
    ).toContain(
      "Measured against the best maker quote: this network has no market quote.",
    );
    const against = quotes(
      view({ result: quoted([offer()], market(24.9)), selected: offer() }),
      100_000000n,
      undefined,
      halfPercent,
    );
    expect(against).toContain(
      "Measured against the market quote on Swap: 0.0249 WETH.",
    );
    expect(against).not.toContain("No quote is within");
    // The market had nothing for this size: the makers' best stands in, and says so.
    expect(
      quotes(
        view({ result: quoted([offer()]), selected: offer() }),
        100_000000n,
        undefined,
        halfPercent,
      ),
    ).toContain(
      "Measured against the best maker quote when you asked: 0.025 WETH. The market had no quote for this size.",
    );
    expect(
      quotes(view(), 100_000000n, undefined, {
        ...halfPercent,
        bps: undefined,
      }),
    ).toContain("Enter a max slippage of 0–99.99%, with at most two decimals.");
  });

  it("takes the best quote within max slippage, and only that", () => {
    const best = offer();
    const next = offer({ maker: OTHER, buyAssets: 24n * 10n ** 15n });
    const result = quoted([best, next], market(24.9));
    // 0.5% under 0.0249 WETH is 0.0247755: the best is within, the next 3.6% under is not.
    const check = darkPoolCheck(result, halfPercent)!;
    expect(check.offer).toBe(best);
    const html = quotes(
      view({ result, selected: best }),
      100_000000n,
      undefined,
      halfPercent,
    );
    expect(html).toMatch(
      /is-picked"><label><input type="radio"[^>]*checked=""/,
    );
    expect(html).toMatch(
      /is-outside"><label><input type="radio" disabled=""[^>]*aria-label="0.024 WETH from 0x0b0B…0b0B"/,
    );
    expect(html).toContain(">Outside slippage<");
    expect(html).not.toContain('role="alert"');
  });

  it("says plainly when no quote is within max slippage: the best price, how far, and Swap", () => {
    const best = offer();
    const html = quotes(
      view({ result: quoted([best], market(25.5)), selected: best }),
      100_000000n,
      undefined,
      halfPercent,
    );
    expect(html).toContain(
      'class="dark-pool-notice dark-pool-outside" role="alert"',
    );
    expect(html).toContain(
      "No quote is within your 0.5% max slippage. The best pays 0.025 WETH, 1.97% below the market quote on Swap: 1.47% past your limit. Allow more slippage, or use Swap.",
    );
    expect(html).toContain(">Use Swap<");
    expect(html).toContain(">Change slippage<");
    // One way to ask again: in the notice, not also above the list.
    expect(html.match(/>Ask again</g)).toHaveLength(1);
    expect(html).toContain(">Outside slippage<");
  });

  it("says when a quote that ran out under review is being asked for again", () => {
    expect(
      quotes(view({ asking: true }), 100_000000n, undefined, halfPercent, 1),
    ).toContain(
      "The quote ran out during review. Asking the same makers again…",
    );
    expect(
      quotes(view({ asking: true }), 100_000000n, undefined, halfPercent, 0),
    ).toContain("Asking makers for quotes…");
  });

  it("keeps the tab with an empty state when no maker is listed", () => {
    const html = quotes(view({ makers: [] }));
    expect(html).toContain("No makers are quoting right now.");
    expect(html).toContain("Anyone can run a maker →");
    expect(html).toContain(`href="${RUN_A_MAKER_URL}"`);
    expect(RUN_A_MAKER_URL).toBe("https://docs.sealpool.app/maker/");
    expect(quotes(view({ loaded: false, makers: [] }))).toContain(
      "Loading makers…",
    );
  });
});

afterEach(() => setRfqProgress(undefined));

describe("the review of a private-quote trade", () => {
  const base: ActionReviewDetails = {
    title: "Review trade",
    symbol: "USDC" as TokenSymbol,
    amount: "100 USDC",
    details: [{ label: "Sell from", value: "USDC · Idle" }],
    terms: [],
    note: "",
    summaryTitle: "Trade terms",
    network: "Sepolia",
  };
  const tokens = {
    sell: { symbol: "USDC", decimals: 6, fee: 420_000n },
    buy: { symbol: "WETH", decimals: 18 },
  };
  it("shows the trade's arithmetic: what the maker pays, the relayer fee, exactly what you receive", () => {
    const review = darkPoolReview(base, {
      offer: offer(),
      symbol: "WETH" as TokenSymbol,
      decimals: 18,
      receive: rfqReceive(offer(), tokens),
      into: "WETH · Idle",
      chosen: "WETH · Aave",
    });
    expect(review.receive).toEqual({
      symbol: "WETH",
      amount: "0.025 WETH",
      label: "You receive",
    });
    expect(review.details).toEqual([
      { label: "Sell from", value: "USDC · Idle" },
      { label: "Receive into", value: "WETH · Idle" },
    ]);
    expect(review.terms.map((t) => t.label)).toEqual([
      "Maker pays",
      "Fee",
      "You receive exactly",
      "Maker",
      "Quote valid for",
      "Network gas",
    ]);
    // The fee is charged in the sold token, on top of the sale: nothing comes off what arrives.
    expect(review.terms[0].value).toBe("0.025 WETH");
    expect(review.terms[1].value).toBe("0.42 USDC · on top of your sale");
    expect(review.terms[1].title).toMatch(/^0\.42 USDC, charged in USDC/);
    expect(review.terms[2]).toMatchObject({
      value: "0.025 WETH",
      emphasis: true,
    });
    // While its quote holds, a countdown; once it is being taken, "Accepted".
    const validity = () => renderToStaticMarkup(<>{review.terms[4].value}</>);
    expect(validity()).toMatch(/>1:\d\d</);
    expect(renderToStaticMarkup(<>{review.terms[4].name}</>)).toBe(
      "Quote valid for",
    );
    const reviewed = (review.terms[4].value as { props: { offer: MakerOffer } })
      .props.offer;
    setRfqProgress(
      startRfqProgress({
        ...reviewed,
        requestId: `0x${"11".repeat(32)}`,
        chainId: 11155111,
      }),
    );
    expect(validity()).toContain("Accepted");
    expect(validity()).not.toContain("Expired");
    // "Accepted" is no length of time: the row is then named "Quote".
    expect(renderToStaticMarkup(<>{review.terms[4].name}</>)).toBe("Quote");
    // Never the public market: if the maker doesn't pay, nothing is traded.
    expect(review.note).toMatch(/nothing is traded/);
    expect(review.note).toContain(
      "The maker pays into WETH · Idle, not WETH · Aave.",
    );
    expect(
      darkPoolReview(base, {
        offer: offer(),
        symbol: "WETH" as TokenSymbol,
        decimals: 18,
        receive: rfqReceive(offer(), tokens),
        into: "WETH · Idle",
        chosen: "WETH · Idle",
      }).note,
    ).not.toContain("not WETH");
  });

  it("takes a relayer fee paid from the bought position off what you receive", () => {
    // A fee in shares of the bought position, at the quote's own price: 0.00042 WETH.
    const paidFromIt = offer({
      feePosition: buy.id,
      feeShares: 420n * 10n ** 18n,
    });
    const review = darkPoolReview(base, {
      offer: paidFromIt,
      symbol: "WETH" as TokenSymbol,
      decimals: 18,
      receive: rfqReceive(paidFromIt, tokens),
      into: "WETH · Idle",
    });
    const rows = review.terms.slice(0, 3).map((t) => [t.label, t.value]);
    expect(rows).toEqual([
      ["Maker pays", "0.025 WETH"],
      ["Fee", "−0.00042 WETH"],
      ["You receive exactly", "0.02458 WETH"],
    ]);
    expect(review.receive?.amount).toBe("0.02458 WETH");
  });
});

describe("a maker trade's settlement", () => {
  const REQUEST = `0x${"11".repeat(32)}`;
  const HASH = `0x${"ab".repeat(32)}`;
  const started = Date.now() - 30_000;
  const trade = () =>
    [
      ["proving", started + 100],
      ["proved", started + 3_000],
      ["accepted", started + 3_400],
      ["maker-leg", started + 17_400],
      ["settling", started + 17_900],
    ].reduce(
      (progress, [stage, at]) =>
        advanceRfqProgress(progress, stage as never, {}, at as number),
      startRfqProgress(
        { ...offer(), requestId: REQUEST, chainId: 11155111 },
        started,
      ),
    );
  const items = (html: string) =>
    [...html.matchAll(/<li data-state="(\w+)">.*?<\/li>/g)].map((match) => [
      match[1],
      match[0].replace(/<[^>]+>/g, ""),
    ]);

  it("lists its steps with their times, the running one saying what it waits for", () => {
    const html = renderToStaticMarkup(<RfqSteps progress={trade()} />);
    const steps = items(html);
    expect(steps.map(([state]) => state)).toEqual([
      "done",
      "done",
      "done",
      "running",
      "waiting",
    ]);
    // From the click: the proof's preparation is part of its step.
    expect(steps[0][1]).toBe("Proof generated, done3.0 s");
    expect(steps[1][1]).toBe("Sent to the maker, done0.4 s");
    expect(steps[2][1]).toBe("Maker signed its side, done14 s");
    expect(steps[3][1]).toContain(
      `Confirmed on chain, in progress${RFQ_STAGE_TEXT.settling} · `,
    );
    expect(steps[4][1]).toBe("5Private balance updated, waiting");
    // No transaction yet: nothing to link.
    expect(html).not.toContain("Transaction hash");
  });

  it("links the settlement transaction once it is found", () => {
    const html = renderToStaticMarkup(
      <RfqSteps
        progress={advanceRfqProgress(trade(), "confirmed", {
          transactionHash: HASH,
        })}
      />,
    );
    expect(html).toContain("Transaction hash");
    expect(html).toContain(`href="https://sepolia.etherscan.io/tx/${HASH}"`);
    expect(items(html)[3][0]).toBe("done");
    expect(items(html)[4][0]).toBe("running");
  });

  it("marks the step a failed trade stopped at, beside why", () => {
    const failed = failRfqProgress(
      advanceRfqProgress(
        startRfqProgress({ ...offer(), requestId: REQUEST, chainId: 11155111 }),
        "accepted",
      ),
    );
    const html = renderToStaticMarkup(
      <MakerFailedNotice
        text="The maker didn’t settle, so nothing was traded."
        progress={failed}
      />,
    );
    expect(items(html).map(([state]) => state)).toEqual([
      "done",
      "done",
      "failed",
      "waiting",
      "waiting",
    ]);
    expect(items(html)[2][1]).toMatch(
      /^Maker signed its side, failedStopped after \d+ s$/,
    );
    // Without a failed trade, only the reason.
    expect(
      renderToStaticMarkup(
        <MakerFailedNotice text="Why." progress={trade()} />,
      ),
    ).not.toContain("review-steps");
  });
});

describe("the swap ticket", () => {
  const ticket = (
    mode: TicketMode,
    darkPool?: DarkPoolView,
    amount = "100",
    held = 10n ** 18n,
  ) =>
    renderToStaticMarkup(
      <PositionSwapTicket
        config={config}
        balances={{ [sell.id]: held }}
        sell={sell}
        buy={buy}
        select={() => {}}
        amount={amount}
        setAmount={() => {}}
        mode={mode}
        setMode={() => {}}
        busy={false}
        opened
        open={() => {}}
        marketAvailable
        relayAvailable
        review={() => {}}
        expiry={{ amount: "30", unit: "minutes" } as never}
        setExpiry={() => {}}
        darkPool={darkPool}
      />,
    );
  const tabs = (html: string) =>
    [
      ...html.matchAll(
        /<button([^>]*\baria-pressed="(?:true|false)"[^>]*)>(.*?)<\/button>/g,
      ),
    ].map(
      ([, attributes, text]) =>
        attributes.match(/aria-label="([^"]+)"/)?.[1] ?? text,
    );

  it("has three tabs when the deployment has an RFQ adapter, two without", () => {
    expect(tabs(ticket("market", view()))).toEqual([
      "Swap",
      "Limit",
      "Private quotes",
    ]);
    expect(tabs(ticket("market"))).toEqual(["Swap", "Limit"]);
  });

  it("with less than the amount held, asks no maker or relayer and says so", () => {
    const html = ticket("rfq", view(), "100", 0n);
    expect(html).toContain(`Insufficient ${sell.symbol} balance`);
    expect(html).not.toContain("Get best quote</button>");
    expect(html).toMatch(
      /<button class="button primary swap-page-review"[^>]*disabled/,
    );
  });

  it("keeps Swap a market order: no maker, no route", () => {
    const html = ticket("market", view({ result: quoted([offer()]) }));
    expect(html).not.toMatch(/maker/i);
    expect(html).not.toContain("Route");
    expect(html).toContain("Review swap");
  });

  it("takes the private quote's amount from the picked quote, exactly", () => {
    const html = ticket(
      "rfq",
      view({ result: quoted([offer()]), selected: offer() }),
    );
    expect(html).toContain(
      "Maximum privacy: a maker pays you in one private transaction; assets and amounts never show onchain.",
    );
    expect(html).toContain("Exact, after fees · maker quote");
    expect(html).toMatch(
      /aria-label="Estimated swap output"[^>]*>[\s\S]*?0\.025</,
    );
    expect(html).not.toContain("You receive at least");
    // Max slippage is set where the Swap tab sets it.
    expect(html).toContain('aria-label="Swap settings"');
    expect(html).toMatch(
      /<button class="button primary swap-page-review"[^>]*>Review trade</,
    );
    // No quote to take: nothing to review, and asking again can't lift a maker's maximum.
    expect(
      ticket("rfq", view({ result: { phase: "none", why: "large" } })),
    ).toMatch(
      /<button class="button primary swap-page-review" disabled=""[^>]*>Get best quote</,
    );
  });

  it("reviews a quote only within max slippage; otherwise it asks again", () => {
    const best = offer();
    // Within 0.5% of the market quote: one click reviews it.
    expect(
      ticket(
        "rfq",
        view({ result: quoted([best], market(24.9)), selected: best }),
      ),
    ).toMatch(/swap-page-review"(?! disabled)[^>]*>Review trade</);
    // 2% under it: never reviewed; the button asks for new quotes.
    expect(
      ticket(
        "rfq",
        view({ result: quoted([best], market(25.5)), selected: best }),
      ),
    ).toMatch(/swap-page-review"(?! disabled)[^>]*>Get best quote</);
  });

  it("asks makers only from its Get best quote button, for the rounded size", () => {
    // Nothing asked yet: the main button asks, and the ticket says for what.
    const idle = ticket("rfq", view(), "1234.56");
    expect(idle).toMatch(
      /<button class="button primary swap-page-review"(?! disabled)[^>]*>Get best quote</,
    );
    expect(idle).toContain("for 1,200 USDC, and takes the best quote");
    expect(idle).not.toContain("Review trade");
    // While makers are being asked it says so, and waits.
    expect(ticket("rfq", view({ asking: true }))).toMatch(
      /<button class="button primary swap-page-review" disabled=""[^>]*>Getting best quote…</,
    );
    // Without makers, or while a trade runs, it waits.
    for (const waiting of [view({ makers: [] }), view({ askAgain: undefined })])
      expect(ticket("rfq", waiting)).toMatch(
        /<button class="button primary swap-page-review" disabled=""[^>]*>Get best quote</,
      );
    // A miss asking again may change: the button asks again.
    expect(
      ticket("rfq", view({ result: { phase: "none", why: "unanswered" } })),
    ).toMatch(
      /<button class="button primary swap-page-review"(?! disabled)[^>]*>Get best quote</,
    );
    // Every quote expired: ask for new ones.
    const expired = offer({ validUntil: now() - 1 });
    expect(
      ticket("rfq", view({ result: quoted([expired]), selected: expired })),
    ).toMatch(/swap-page-review"[^>]*>Get best quote</);
  });
});

describe("settling from the wallet", () => {
  it("is offered per trade, off by default, with the linking warning", () => {
    const base = view({ result: quoted([offer()]), selected: offer() });
    // No connected wallet: no choice at all.
    expect(quotes(base)).not.toContain("settle from my wallet");
    const off = quotes({
      ...base,
      walletFallback: { on: false, set: () => {} },
    });
    expect(off).toContain("If the relayer stalls, settle from my wallet");
    expect(off).toContain("links it to this trade");
    expect(off).not.toMatch(
      /dark-pool-wallet-fallback"><input type="checkbox" checked=""/,
    );
    const on = quotes({ ...base, walletFallback: { on: true, set: () => {} } });
    expect(on).toMatch(
      /dark-pool-wallet-fallback"><input type="checkbox" checked=""/,
    );
  });
});
