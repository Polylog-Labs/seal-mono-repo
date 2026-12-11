import { describe, expect, it } from "vitest";
import { initialDemo } from "./demo";
import {
  combineDemoNotes,
  demoNoteRows,
  demoPositions,
  followDemoNotes,
  type DemoPosition,
} from "./demo-notes";

const unit = 1_000_000n;
const tokens = [
  { symbol: "USDC", mode: "aave" },
  { symbol: "USDT", mode: "aave" },
] as const;
const position = (balance: bigint): DemoPosition => ({
  key: "USDC:aave",
  id: "1",
  symbol: "USDC",
  mode: "aave",
  decimals: 6,
  balance,
});

describe("sandbox notes", () => {
  it("open as the seeded history left them: three USDC notes to combine, one USDT", () => {
    const state = initialDemo(false, 0);
    const positions = demoPositions(state, tokens);
    expect(followDemoNotes(state.notes, positions)).toEqual(state.notes);
    const rows = demoNoteRows(state.notes, positions);
    expect(
      rows.map(({ label, notes, combine }) => [label, notes, combine]),
    ).toEqual([
      ["USDC · Aave", 3, true],
      ["USDT · Aave", 1, false],
    ]);
  });

  it("gain a note when a balance grows and spend the largest when it shrinks", () => {
    const notes = { "USDC:aave": [500n * unit, 100n * unit] };
    // A deposit of 50: a new note.
    expect(
      followDemoNotes(notes, [position(650n * unit)])["USDC:aave"],
    ).toEqual([500n * unit, 100n * unit, 50n * unit]);
    // A send of 120: the 500 note is spent, its change kept.
    expect(
      followDemoNotes(notes, [position(480n * unit)])["USDC:aave"],
    ).toEqual([380n * unit, 100n * unit]);
    // Everything spent: no notes.
    expect(followDemoNotes(notes, [position(0n)])).toEqual({});
  });

  it("combine a position's notes into one with the same total", () => {
    const notes = { "USDC:aave": [500n * unit, 100n * unit, 7n * unit] };
    expect(combineDemoNotes(notes, "USDC:aave")["USDC:aave"]).toEqual([
      607n * unit,
    ]);
    expect(
      demoNoteRows(combineDemoNotes(notes, "USDC:aave"), [
        position(607n * unit),
      ])[0].combine,
    ).toBe(false);
  });

  it("splits each asset into its idle and Aave positions", () => {
    const state = initialDemo(false, 0);
    const positions = demoPositions(
      { ...state, idleBalances: { USDC: 1000n * unit } },
      tokens,
    );
    const usdc = positions.filter((p) => p.symbol === "USDC");
    expect(usdc.map((p) => [p.mode, p.balance])).toEqual([
      ["idle", 1000n * unit],
      ["aave", state.balances.USDC - 1000n * unit],
    ]);
  });
});
