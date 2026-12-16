import { expect, it } from "vitest";
import { orderFunding } from "./order-funding";

const note = (index: number, shares: bigint, committed = true) => ({
  index,
  shares,
  committed,
  cm: "0x" + index.toString(16).padStart(64, "0"),
});
const limit = {
  notes: [note(1, 250n)],
  shares: 100n,
  market: false,
  canCommit: false,
};

it("reviews a wallet-free hold instead of quoting an unusable split", () => {
  expect(orderFunding(limit)).toEqual({
    route: "hold",
    held: 250n,
    leaves: [1n],
  });
  expect(orderFunding({ ...limit, canCommit: true })?.route).toBe("split");
  expect(orderFunding({ ...limit, shares: 250n })?.route).toBe("direct");
  expect(orderFunding({ ...limit, shares: 251n })).toBeUndefined();
});

it("can use a committed pair even with a newer exact match", () => {
  const notes = [note(1, 40n), note(2, 60n), note(3, 100n, false)];
  expect(orderFunding({ ...limit, notes })).toEqual({
    route: "direct",
    held: 100n,
    leaves: [2n, 1n],
  });
  expect(orderFunding({ ...limit, notes: notes.slice(1) })?.route).toBe(
    "wallet",
  );
  expect(orderFunding({ ...limit, notes, canCommit: true })?.leaves).toEqual([
    3n,
  ]);
});

it("never holds a maker-exposed note, even if already committed", () => {
  const exposed = new Set([1n]);
  expect(orderFunding({ ...limit, exposed })).toEqual({
    route: "wallet",
    held: 250n,
    resplit: true,
  });
  expect(orderFunding({ ...limit, exposed, canCommit: true })?.route).toBe(
    "split",
  );
  expect(orderFunding({ ...limit, exposed, market: true })?.route).toBe(
    "split",
  );
});

it("does not impose a limit order's root requirement on market swaps", () => {
  expect(
    orderFunding({ ...limit, market: true, notes: [note(1, 250n, false)] })
      ?.route,
  ).toBe("direct");
});
