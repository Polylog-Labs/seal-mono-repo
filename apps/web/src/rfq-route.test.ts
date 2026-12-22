import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAddress } from "ethers";
import { RFQ_DESKS } from "@seal-pool/sdk/stark";
import type { ListedMaker } from "./rfq-route";
import {
  ASK_AGAIN,
  MAKER_SKIP_REFUSALS,
  RFQ_STAGE_TEXT,
  RFQ_ACCEPT_ALLOWANCE_SECONDS,
  RFQ_ASK_MAKERS,
  addRefusal,
  afterMakerFailure,
  belowReferenceBps,
  checkQuotes,
  chosenMakers,
  countdown,
  darkPoolText,
  makerFit,
  makerPair,
  mergeRfqRefusals,
  offerLive,
  outsideSlippageText,
  pairListings,
  percentText,
  pickMakers,
  pickedOffer,
  randomBelow,
  readMakerChoice,
  refusalCounts,
  rfqReference,
  rfqSizeBucket,
  routeAmount,
  saveMakerChoice,
  slippageFloor,
  usableUntil,
  type DarkPoolMiss,
  type MakerOffer,
  type RfqRefusalRecord,
} from "./rfq-route";
import type { Config } from "./types";

const USDC = getAddress("0x00000000000000000000000000000000000000a1");
const WETH = getAddress("0x00000000000000000000000000000000000000b1");
const AWETH = getAddress("0x00000000000000000000000000000000000000b2");
const ALICE = getAddress("0x000000000000000000000000000000000000a11c");
const BOB = getAddress("0x0000000000000000000000000000000000000b0b");
const config = {
  chainId: 1,
  pool: "0x00000000000000000000000000000000000C0001",
  deploymentId: "ethereum",
} as unknown as Config;

const listing = (
  maker: string,
  pairs: [string, string][],
  maxShares = 10n ** 30n,
  minShares = 1n,
): ListedMaker => ({
  maker,
  pairs: pairs.map(([sellPosition, buyPosition]) => ({
    sellPosition,
    buyPosition,
  })),
  minShares,
  maxShares,
});

const offer = (over: Partial<MakerOffer> = {}): MakerOffer => ({
  maker: ALICE,
  buyPosition: WETH,
  buyShares: 10n ** 24n,
  buyAssets: 10n ** 18n,
  feeShares: 0n,
  validUntil: 1_000_100,
  ...over,
});
const NOW = 1_000_000;

let storage: Map<string, string>;
beforeEach(() => {
  storage = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (name: string) => storage.get(name) ?? null,
    setItem: (name: string, value: string) => storage.set(name, value),
    removeItem: (name: string) => storage.delete(name),
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("maker choice", () => {
  it("remembers the maker choice per deployment and rejects malformed ones", () => {
    expect(readMakerChoice(config)).toEqual({ kind: "all" });
    saveMakerChoice(config, { kind: "one", maker: ALICE });
    expect(readMakerChoice(config)).toEqual({ kind: "one", maker: ALICE });
    // Another pool keeps its own choice.
    expect(
      readMakerChoice({ ...config, pool: "0x" + "12".repeat(20) } as Config),
    ).toEqual({ kind: "all" });
    saveMakerChoice(config, { kind: "list", makers: [ALICE, BOB] });
    expect(readMakerChoice(config)).toEqual({
      kind: "list",
      makers: [ALICE, BOB],
    });
    saveMakerChoice(config, { kind: "all" });
    expect(storage.size).toBe(0);
    const key = `seal:swap-makers:v1:1:${config.pool.toLowerCase()}`;
    storage.set(key, JSON.stringify({ kind: "one", maker: "desk_1" }));
    expect(readMakerChoice(config)).toEqual({ kind: "one", maker: "desk_1" });
    storage.set(key, JSON.stringify({ kind: "one", maker: "bad maker!" }));
    expect(readMakerChoice(config)).toEqual({ kind: "all" });
    storage.set(key, JSON.stringify({ kind: "list", makers: [ALICE, 7] }));
    expect(readMakerChoice(config)).toEqual({ kind: "all" });
    storage.set(key, "{");
    expect(readMakerChoice(config)).toEqual({ kind: "all" });
  });

  it("survives blocked storage", () => {
    const blocked = () => {
      throw new Error("blocked");
    };
    vi.stubGlobal("localStorage", {
      getItem: blocked,
      setItem: blocked,
      removeItem: blocked,
    });
    expect(readMakerChoice(config)).toEqual({ kind: "all" });
    expect(() =>
      saveMakerChoice(config, { kind: "one", maker: ALICE }),
    ).not.toThrow();
  });
});

describe("formats", () => {
  it("formats amounts and countdowns for one line", () => {
    expect(routeAmount(10n ** 18n, 18, "WETH", "nearest")).toBe("1");
    expect(routeAmount(3_500_123_456n, 6, "XAUT", "nearest")).toBe(
      "3,500.123456",
    );
    expect(routeAmount(3_500_123_456n, 6, "USDC", "nearest")).toBe("3,500.123");
    expect(routeAmount(312_500_000_000_000n, 18, "WETH", "nearest")).toBe(
      "0.000313",
    );
    expect(countdown(65)).toBe("1:05");
    expect(countdown(9.7)).toBe("0:09");
    expect(countdown(-3)).toBe("0:00");
  });

  it("says in one line what each stage of a maker trade is doing", () => {
    expect(Object.keys(RFQ_STAGE_TEXT)).toEqual([
      "fee",
      "proving",
      "proved",
      "accepted",
      "maker-leg",
      "submitting",
      "settling",
      "confirmed",
      "settled",
    ]);
    for (const text of Object.values(RFQ_STAGE_TEXT))
      expect(text).toMatch(/^[A-Z].*[.…]$/);
  });
});

describe("makers asked", () => {
  const a = listing(ALICE, [[USDC, WETH]]);
  const b = listing(BOB, [[USDC, AWETH]], 1000n);
  it("asks every maker but those with repeated refusals", () => {
    expect(chosenMakers([a, b], { kind: "all" })).toEqual([a, b]);
    const counts = { [ALICE.toLowerCase()]: MAKER_SKIP_REFUSALS };
    expect(chosenMakers([a, b], { kind: "all" }, counts)).toEqual([b]);
    // A maker chosen by name is asked regardless.
    expect(chosenMakers([a, b], { kind: "one", maker: ALICE }, counts)).toEqual(
      [a],
    );
    expect(
      chosenMakers([a, b], { kind: "list", makers: [BOB.toLowerCase()] }),
    ).toEqual([b]);
  });

  it("tries the token's other position when makers quote only that one", () => {
    // The ticket wants Aave WETH; only idle WETH is quoted for this size.
    expect(makerPair([a, b], USDC, [AWETH, WETH], 5000n)).toEqual({
      buyPosition: WETH,
      makers: [a],
    });
    expect(makerPair([a, b], USDC, [AWETH, WETH], 500n)).toEqual({
      buyPosition: AWETH,
      makers: [b],
    });
    expect(makerPair([a, b], WETH, [USDC], 5n)).toBeUndefined();
    expect(pairListings([a, b], USDC, [AWETH])).toEqual([b]);
    expect(pairListings([a, b], WETH, [USDC])).toEqual([]);
  });

  it("uses the larger Aave share bound only for its sell position", () => {
    const limit = 50_000n * 10n ** 6n;
    const desk = listing(
      ALICE,
      [
        [WETH, USDC],
        [AWETH, USDC],
      ],
      limit,
    );
    const aaveLimit = limit * 1_000_000n;
    desk.pairs[1].maxShares = aaveLimit.toString();
    expect(makerFit([desk], WETH, [USDC], limit)).toBe("ok");
    expect(makerFit([desk], WETH, [USDC], limit + 1n)).toBe("large");
    expect(makerFit([desk], AWETH, [USDC], aaveLimit)).toBe("ok");
    expect(makerFit([desk], AWETH, [USDC], aaveLimit + 1n)).toBe("large");
    desk.pairs[1].maxShares = "unknown";
    expect(makerPair([desk], AWETH, [USDC], 1n)).toBeUndefined();
  });

  it("says before asking whether the pair is listed and the size fits", () => {
    const small = listing(ALICE, [[USDC, WETH]], 100n, 10n);
    const large = listing(BOB, [[USDC, WETH]], 50n, 20n);
    expect(makerFit([small, large], USDC, [WETH], 30n)).toBe("ok");
    expect(makerFit([small, large], WETH, [USDC], 30n)).toBe("pair");
    // Above every maker's max: low liquidity, said plainly.
    expect(makerFit([small, large], USDC, [WETH], 101n)).toBe("large");
    expect(makerFit([small, large], USDC, [WETH], 5n)).toBe("small");
    // Under one minimum and over the other maximum.
    expect(
      makerFit(
        [listing(ALICE, [[USDC, WETH]], 100n, 60n), large],
        USDC,
        [WETH],
        55n,
      ),
    ).toBe("large");
  });
});

describe("max slippage", () => {
  const live = NOW + 60 + RFQ_ACCEPT_ALLOWANCE_SECONDS;
  const best = offer({ maker: ALICE, buyAssets: 1000n, validUntil: live });
  const next = offer({ maker: BOB, buyAssets: 994n, validUntil: live });
  const market = (amount: bigint) => ({ source: "market" as const, amount });

  it("measures against the market quote, or the best maker quote without one", () => {
    expect(rfqReference([best, next], 1010n)).toEqual(market(1010n));
    expect(rfqReference([next, best])).toEqual({
      source: "makers",
      amount: 1000n,
    });
    // A pool that can't answer quotes nothing: the makers' best stands in.
    expect(rfqReference([best], 0n)).toEqual({
      source: "makers",
      amount: 1000n,
    });
    expect(rfqReference([])).toBeUndefined();
    // The floor rounds down, as the Swap tab's minimum does.
    expect(slippageFloor(1000n, 50)).toBe(995n);
    expect(slippageFloor(999n, 50)).toBe(994n);
    expect(slippageFloor(1000n, 0)).toBe(1000n);
    expect(() => slippageFloor(1000n, -1)).toThrow(RangeError);
    expect(belowReferenceBps(1000n, 980n)).toBe(200);
    expect(belowReferenceBps(3n, 2n)).toBe(3334);
    expect(belowReferenceBps(1000n, 1200n)).toBe(0);
    expect(percentText(50)).toBe("0.5%");
    expect(percentText(128)).toBe("1.28%");
  });

  it("takes the best quote within max slippage at once", () => {
    // 0.5% under a market quote of 1,000 is 995: the best, at 1,000, is taken.
    const check = checkQuotes([best, next], market(1000n), 50, NOW);
    expect(check).toEqual({
      reference: market(1000n),
      floor: 995n,
      best,
      offer: best,
    });
    // A quote paying more than the market is within any slippage.
    expect(checkQuotes([best], market(900n), 0, NOW)?.offer).toBe(best);
    // The best ran out: the next live one, if it is within.
    const gone = { ...best, validUntil: NOW + RFQ_ACCEPT_ALLOWANCE_SECONDS };
    expect(checkQuotes([gone, next], market(1000n), 50, NOW)?.offer).toBe(
      undefined,
    );
    expect(checkQuotes([gone, next], market(1000n), 60, NOW)?.offer).toBe(next);
    // Without a market quote, the round's best is the reference, so it is always taken.
    expect(checkQuotes([best, next], undefined, 0, NOW)?.offer).toBe(best);
    expect(checkQuotes([], undefined, 50, NOW)).toBeUndefined();
  });

  it("takes nothing outside max slippage, and says how far the best is", () => {
    const check = checkQuotes([best, next], market(1020n), 50, NOW)!;
    expect(check.offer).toBeUndefined();
    expect(check.best).toBe(best);
    expect(check.floor).toBe(1014n);
    const text = outsideSlippageText(check, 50, (v) => `${v} wei`);
    // 20 under 1,020 is 1.97% (rounded up), 1.47% past a 0.5% limit.
    expect(text).toBe(
      "No quote is within your 0.5% max slippage. The best pays 1000 wei, 1.97% below the market quote on Swap: 1.47% past your limit. Allow more slippage, or use Swap.",
    );
    // A renewal held to the first round's best maker quote.
    expect(
      outsideSlippageText(
        checkQuotes([next], { source: "makers", amount: 1000n }, 50, NOW)!,
        50,
        (v) => `${v} wei`,
      ),
    ).toBe(
      "No quote is within your 0.5% max slippage. The best pays 994 wei, 0.6% below the best maker quote when you asked: 0.1% past your limit. Allow more slippage, or use Swap.",
    );
    // Every quote ran out: nothing to name.
    expect(
      outsideSlippageText(
        checkQuotes([{ ...best, validUntil: NOW }], market(1020n), 50, NOW)!,
        50,
        String,
      ),
    ).toBe(
      "No quote is within your 0.5% max slippage. Ask again, or use Swap.",
    );
  });
});

describe("what a request tells makers", () => {
  it("rounds the size down to two significant figures, never up", () => {
    // 1,234.56 USDC → 1,200; 0.0123456 WETH → 0.012; 99 USDC stays.
    expect(rfqSizeBucket(1234_560000n)).toBe(1200_000000n);
    expect(rfqSizeBucket(12_345_600_000_000_000n)).toBe(
      12_000_000_000_000_000n,
    );
    expect(rfqSizeBucket(99_000000n)).toBe(99_000000n);
    expect(rfqSizeBucket(100_999999n)).toBe(100_000000n);
    expect(rfqSizeBucket(19_999999n)).toBe(19_000000n);
    // At most ~9% below what was entered, and never above it.
    for (const value of [
      1n,
      7n,
      10n,
      99n,
      109n,
      1099n,
      123456789n,
      10n ** 24n + 1n,
    ]) {
      const bucket = rfqSizeBucket(value);
      expect(bucket <= value).toBe(true);
      expect(bucket * 100n >= value * 90n).toBe(true);
      // A bucket is its own bucket: asking for it again asks the same size.
      expect(rfqSizeBucket(bucket)).toBe(bucket);
    }
    expect(rfqSizeBucket(0n)).toBe(0n);
    expect(rfqSizeBucket(-5n)).toBe(0n);
    // Many amounts share one bucket.
    expect(
      new Set([1201n, 1250n, 1299n].map((v) => rfqSizeBucket(v * 10n ** 6n)))
        .size,
    ).toBe(1);
  });

  it("asks a few makers, picked at random, in their listed order", () => {
    const listed = ["a", "b", "c", "d", "e", "f"];
    expect(RFQ_ASK_MAKERS).toBe(3);
    // Each maker asked is paid at its own desk index, which a restore from the words tries.
    expect(RFQ_ASK_MAKERS).toBeLessThanOrEqual(RFQ_DESKS);
    // Fewer than the cap: all of them.
    expect(pickMakers(["a", "b"])).toEqual(["a", "b"]);
    // A fixed draw: swap 0↔5, keep 1, swap 2↔3; the first three are f, b, d.
    const draws = [5, 0, 1];
    expect(pickMakers(listed, 3, () => draws.shift()!)).toEqual([
      "b",
      "d",
      "f",
    ]);
    // Every pick is 3 distinct listed makers, and over many requests every maker is asked.
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const picked = pickMakers(listed);
      expect(picked).toHaveLength(3);
      expect(new Set(picked).size).toBe(3);
      expect(picked.every((m) => listed.includes(m))).toBe(true);
      expect([...picked].sort()).toEqual(picked);
      picked.forEach((m) => seen.add(m));
    }
    expect(seen.size).toBe(listed.length);
  });

  it("draws uniformly from the platform's CSPRNG", () => {
    const spy = vi.spyOn(crypto, "getRandomValues");
    const counts = [0, 0, 0];
    for (let i = 0; i < 3000; i++) counts[randomBelow(3)]++;
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
    for (const count of counts) expect(count).toBeGreaterThan(850);
    expect(() => randomBelow(0)).toThrow(RangeError);
    expect(() => randomBelow(1.5)).toThrow(RangeError);
    expect(randomBelow(1)).toBe(0);
  });
});

describe("the quote list", () => {
  it("preselects the best quote and keeps a pick", () => {
    const best = offer({ maker: ALICE });
    const other = offer({ maker: BOB, buyAssets: 1n });
    expect(pickedOffer([best, other])).toBe(best);
    expect(pickedOffer([best, other], BOB.toLowerCase())).toBe(other);
    // A maker no longer quoting: back to the best.
    expect(pickedOffer([best, other], "0x" + "99".repeat(20))).toBe(best);
    expect(pickedOffer([])).toBeUndefined();
    // The best ran out and another holds: that one, unless the expired one was picked.
    const later = offer({ maker: BOB, buyAssets: 1n, validUntil: NOW + 100 });
    const gone = offer({ maker: ALICE, validUntil: NOW + 10 });
    expect(pickedOffer([gone, later], undefined, NOW)).toBe(later);
    expect(pickedOffer([gone, later], ALICE, NOW)).toBe(gone);
  });

  it("stops offering a quote once too little time is left to prove the leg", () => {
    const quoted = offer({ validUntil: NOW + 100 });
    expect(usableUntil(quoted)).toBe(NOW + 100 - RFQ_ACCEPT_ALLOWANCE_SECONDS);
    expect(offerLive(quoted, NOW)).toBe(true);
    expect(offerLive(quoted, NOW + 100 - RFQ_ACCEPT_ALLOWANCE_SECONDS)).toBe(
      false,
    );
  });

  it("says plainly when no maker can fill, and always names Swap", () => {
    const misses: DarkPoolMiss[] = [
      "chosen",
      "pair",
      "small",
      "large",
      "unanswered",
      "networkFee",
      "unreachable",
      "fee",
      "price",
      "failed",
    ];
    for (const why of misses) expect(darkPoolText(why)).toContain("Swap");
    expect(darkPoolText("large")).toBe(
      "Insufficient maker liquidity for this size. Try a smaller amount, or use Swap.",
    );
    expect(darkPoolText("unanswered")).toBe(darkPoolText("large"));
    expect(darkPoolText("failed")).toMatch(/^The maker didn’t settle/);
    // Asking again can't change a listing's bounds.
    expect(ASK_AGAIN.has("large")).toBe(false);
    expect(ASK_AGAIN.has("unanswered")).toBe(true);
    expect(ASK_AGAIN.has("networkFee")).toBe(true);
    // Combining notes, as its text says, can.
    expect(ASK_AGAIN.has("notes")).toBe(true);
    expect(darkPoolText("networkFee")).toContain("network fee");
  });
});

describe("after a maker trade fails", () => {
  const id = "0x" + "aa".repeat(32);
  const proved = { requestId: id, notes: [7n, 8n], leg: {} };
  const unproved = { requestId: id, notes: [7n] };
  it("keeps a proved leg's notes reserved: the maker could still pair it", () => {
    expect(
      afterMakerFailure({
        legs: [proved],
        requestId: id.toUpperCase().replace("0X", "0x"),
      }),
    ).toEqual({ reserved: true });
  });

  it("drops a leg that never got its proof and frees its notes", () => {
    expect(afterMakerFailure({ legs: [unproved], requestId: id })).toEqual({
      reserved: false,
      drop: unproved,
    });
    // Before any leg (the fee quote failed, say): nothing to free.
    expect(afterMakerFailure({ legs: [], requestId: id })).toEqual({
      reserved: false,
    });
  });
});

describe("refusals", () => {
  const record = (id: string, maker: string, at = 1): RfqRefusalRecord => ({
    id,
    maker,
    at,
    evidence: "{}",
  });
  it("counts once per request against the maker", () => {
    let records = addRefusal(undefined, record("1", ALICE));
    records = addRefusal(records, record("1", ALICE));
    records = addRefusal(records, record("2", ALICE.toLowerCase()));
    records = addRefusal(records, record("3", BOB));
    expect(refusalCounts(records)).toEqual({
      [ALICE.toLowerCase()]: 2,
      [BOB.toLowerCase()]: 1,
    });
    expect(
      refusalCounts([{ id: "x", maker: "desk_1" } as RfqRefusalRecord]),
    ).toEqual({});
  });

  it("keeps the newest and merges devices", () => {
    let records: RfqRefusalRecord[] = [];
    for (let i = 0; i < 120; i++)
      records = addRefusal(records, record(String(i), ALICE, i));
    expect(records).toHaveLength(100);
    expect(records[0].id).toBe("20");
    expect(mergeRfqRefusals(undefined, undefined)).toBeUndefined();
    expect(
      mergeRfqRefusals(
        [record("a", ALICE, 2)],
        [record("b", BOB, 1), record("a", ALICE, 2)],
      ),
    ).toEqual([record("b", BOB, 1), record("a", ALICE, 2)]);
  });
});
