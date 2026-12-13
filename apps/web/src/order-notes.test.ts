import { describe, expect, it, vi } from "vitest";
import {
  oneProofAmount,
  orderNotes,
  quoteSplit,
  spendNotes,
  splitFeeHold,
  splitsFirst,
  worthSplitting,
} from "./order-notes";

const note = (index: number, shares: bigint, committed = true) => ({
  index,
  cm: "0x" + index.toString(16).padStart(64, "0"),
  shares,
  committed,
});

describe("order notes", () => {
  it("prices an inline commit when the split fee crosses the committed balance", async () => {
    const quote = vi.fn(async (newRoot: boolean) => ({
      executor: "0x" + "12".repeat(20),
      deadline: 500n,
      newRoot,
      fee: { precommitment: "0x" + "ab".repeat(32), shares: newRoot ? 5n : 2n },
      submit: async () => {},
    }));
    const commits = (amount: bigint) => amount > 100n;
    const relay = await quoteSplit(99n, commits, quote);
    expect(quote.mock.calls).toEqual([[false], [true]]);
    expect(relay?.fee?.shares).toBe(5n);

    quote.mockClear();
    await quoteSplit(98n, commits, quote);
    await quoteSplit(101n, commits, quote);
    expect(quote.mock.calls).toEqual([[false], [true]]);

    // A refused second quote cannot leave the cheaper one in the review.
    expect(
      await quoteSplit(99n, commits, async (root) =>
        root ? undefined : quote(false),
      ),
    ).toBeUndefined();
  });

  it("offers a paid split only when it frees funds or must refresh the notes", () => {
    const free = [note(1, 103n)];
    const plan = { held: 103n };
    expect(splitFeeHold(free, plan, 100n, 2n)).toBeUndefined();
    expect(splitFeeHold(free, plan, 100n, 3n)).toBe("split-cost");
    expect(splitFeeHold(free, plan, 100n, 4n)).toBe("split-cost");
    const refresh = { ...plan, resplit: true };
    expect(splitFeeHold(free, refresh, 100n, 3n)).toBeUndefined();
    expect(splitFeeHold(free, refresh, 100n, 4n)).toBe("fee");
  });

  it("names the smallest single note covering the order", () => {
    // A 2,400 note and a 500 note for a 100 order: the SDK selects 500.
    const plan = orderNotes([note(1, 500n), note(2, 2400n)], 100n);
    expect(plan).toEqual({ held: 500n, leaves: [1n] });
    expect(worthSplitting(plan!.held, 100n)).toBe(true);
  });

  it("matches the SDK preference for a committed root unless the order can use an exact note", () => {
    const committed = [note(1, 300n), note(2, 250n)];
    const free = [...committed, note(3, 500n, false)];
    const pair = { held: 550n, leaves: [1n, 2n] };
    expect(spendNotes(free, 500n)).toEqual(pair);
    expect(orderNotes(free, 490n)).toEqual(pair);
    expect(orderNotes(free, 500n)).toEqual({ held: 500n, leaves: [3n] });
    expect(orderNotes(free, 500n, new Set([3n]))).toEqual(pair);
    expect(orderNotes(free, 600n)).toEqual({ held: 800n, leaves: [3n, 1n] });
    expect(spendNotes(free, 2000n)).toBeUndefined();
  });

  it("uses a note that already fits, such as one an earlier split made", () => {
    const plan = orderNotes([note(1, 2300n), note(2, 100n)], 100n);
    expect(plan).toEqual({ held: 100n, leaves: [2n] });
    expect(worthSplitting(plan!.held, 100n)).toBe(false);
    // Within 1% still fits; the smallest fitting note wins.
    expect(orderNotes([note(3, 1005n), note(4, 1009n)], 1000n)).toEqual({
      held: 1005n,
      leaves: [3n],
    });
  });

  it("combines the two largest notes and fails beyond them", () => {
    expect(
      orderNotes([note(1, 60n), note(2, 50n), note(3, 40n)], 100n),
    ).toEqual({ held: 110n, leaves: [1n, 2n] });
    expect(orderNotes([note(1, 40n), note(2, 30n), note(3, 30n)], 100n)).toBe(
      undefined,
    );
    expect(orderNotes([note(1, 40n)], 0n)).toBe(undefined);
  });

  it("is not worth splitting for change of 1% or less", () => {
    expect(worthSplitting(1010n, 1000n)).toBe(false);
    expect(worthSplitting(1011n, 1000n)).toBe(true);
  });

  it("never sells a note an RFQ maker saw, and splits first when nothing else covers", () => {
    const notes = [note(1, 100n), note(2, 2400n), note(3, 500n)];
    // Nothing exposed: as before.
    expect(orderNotes(notes, 100n, new Set())).toEqual({
      held: 100n,
      leaves: [1n],
    });
    // The fitting note was in a refused leg. Name the smallest other note that covers it.
    expect(orderNotes(notes, 100n, new Set([1n]))).toEqual({
      held: 500n,
      leaves: [3n],
    });
    expect(orderNotes(notes, 2600n, new Set([1n]))).toEqual({
      held: 2900n,
      leaves: [2n, 3n],
    });
    // Only an exposed note covers the order: split it into fresh notes first.
    expect(orderNotes(notes, 2600n, new Set([3n]))).toEqual({
      held: 2900n,
      resplit: true,
    });
    expect(orderNotes([note(1, 100n)], 100n, new Set([1n]))).toEqual({
      held: 100n,
      resplit: true,
    });
    expect(orderNotes(notes, 5000n, new Set([1n]))).toBe(undefined);
  });
});

/** USDC with idle shares: 10^6 shares a unit, so a 4,999.63 note is 4,999.63 × 10^12 shares. */
const usdc = (whole: number) => BigInt(Math.round(whole * 1e6));
const shares = (whole: number) => usdc(whole) * 1_000_000n;
const ratio = { assets: usdc(10_000), shares: shares(10_000) };
const suggest = (
  notes: ReturnType<typeof note>[],
  amount: number,
  more: Partial<Parameters<typeof oneProofAmount>[0]> = {},
) =>
  oneProofAmount({
    notes,
    market: false,
    amount: usdc(amount),
    decimals: 6,
    ratio,
    ...more,
  });

describe("one proof instead of two", () => {
  it("says when an order splits first, as the review does", () => {
    const notes = [note(1, shares(4999.63))];
    expect(splitsFirst(notes, shares(100), undefined, false)).toBe(true);
    // Within 1% of the note: sold whole, no split.
    expect(splitsFirst(notes, shares(4960), undefined, false)).toBe(false);
    // A swap holds its note for a minute rather than split it.
    expect(splitsFirst(notes, shares(100), undefined, true)).toBe(false);
    // Unless a maker saw it.
    expect(splitsFirst(notes, shares(100), new Set([1n]), true)).toBe(true);
    // Nothing covers it: no split to talk of.
    expect(splitsFirst(notes, shares(6000), undefined, false)).toBe(false);
  });

  it("suggests the nearest note at or below the amount", () => {
    const notes = [note(1, shares(99.63)), note(2, shares(4999.63))];
    // 120 would hold the 4,999.63 note; 99.63 sells the small one whole.
    expect(suggest(notes, 120)).toBe(usdc(99.62));
    // Nothing to suggest for an amount that already needs one proof.
    expect(suggest(notes, 99.63)).toBeUndefined();
    expect(suggest(notes, 99)).toBeUndefined();
  });

  it("applies the 1% rule: a note up to 1% above the order is sold whole", () => {
    const notes = [note(1, shares(1000))];
    // 985 is 1.5% under the note: split. The nearest one-proof amount is above it, inside 1%.
    const above = suggest(notes, 985)!;
    expect(above).toBeGreaterThan(usdc(990));
    expect(above).toBeLessThanOrEqual(usdc(1000));
    expect(splitsFirst(notes, above * 1_000_000n, undefined, false)).toBe(
      false,
    );
    expect(above).toBe(usdc(991.25));
  });

  it("suggests above only when the balance covers it", () => {
    const notes = [note(1, shares(1000))];
    expect(suggest(notes, 985, { balance: usdc(990) })).toBeUndefined();
    expect(suggest(notes, 985, { balance: usdc(1000) })).toBe(usdc(991.25));
  });

  it("offers the two largest notes together", () => {
    const notes = [
      note(1, shares(600)),
      note(2, shares(500)),
      note(3, shares(40)),
    ];
    // 1,000 holds both large notes (1,100), 10% more than it sells: split. The 600 note, whole,
    // is the nearest amount below it.
    expect(suggest(notes, 1000)).toBe(usdc(599.94));
    // Above a 700 minimum, the nearest is the two notes together, within 1% of their sum.
    expect(suggest(notes, 1000, { minimum: usdc(700) })).toBe(usdc(1090.38));
    // Within 1% of the pair already: one proof. Beyond the pair: nothing covers it.
    expect(suggest(notes, 1095)).toBeUndefined();
    expect(suggest(notes, 1200)).toBeUndefined();
  });

  it("offers the committed pair before a larger note outside the root", () => {
    const notes = [
      note(1, shares(600)),
      note(2, shares(500)),
      note(3, shares(2000), false),
    ];
    // The review chooses the two committed inputs up to their combined value.
    const near = suggest(notes, 1200);
    expect(near).toBe(usdc(1099.89));
    expect(orderNotes(notes, near! * 1_000_000n)?.leaves).toEqual([1n, 2n]);
    expect(suggest(notes, 1200, { exposed: new Set([2n]) })).toBe(usdc(599.94));
    expect(suggest(notes, 1000, { minimum: usdc(700) })).toBe(usdc(1090.38));
  });

  it("suggests nothing under the pair's minimum order", () => {
    const notes = [note(1, shares(0.8)), note(2, shares(500))];
    // As few decimals as keep it inside the note's 1%.
    expect(suggest(notes, 2)).toBe(usdc(0.799));
    // Under a 1 USDC minimum it isn't offered: the large note, nearly whole, is next, if covered.
    expect(suggest(notes, 2, { minimum: usdc(1) })).toBe(usdc(495.63));
    expect(
      suggest(notes, 2, { minimum: usdc(1), balance: usdc(100) }),
    ).toBeUndefined();
  });

  it("never offers a note a maker saw", () => {
    const notes = [note(1, shares(99.63)), note(2, shares(4999.63))];
    // The 99.63 note was seen: only the large note, nearly whole, is left.
    expect(suggest(notes, 120, { exposed: new Set([1n]) })).toBe(usdc(4955.89));
    expect(
      suggest(notes, 120, { exposed: new Set([1n]), balance: usdc(4000) }),
    ).toBeUndefined();
    // A swap whose only cover is a seen note: what the fresh notes cover.
    expect(
      suggest([note(1, shares(50)), note(2, shares(500))], 300, {
        exposed: new Set([2n]),
        market: true,
      }),
    ).toBe(usdc(49.99));
  });
});
