import { expect, it } from "vitest";
import { balanceDigits } from "./balance-display";
import {
  CARRY_SECONDS,
  SPIN_ABOVE,
  odometerGlyphs,
  type OdometerGlyph,
} from "./balance-odometer";

const text = (glyphs: OdometerGlyph[]) => glyphs.map((g) => g.char).join("");
/** Each digit's roll, last digit first ("-" at rest). */
const rolls = ({ main, extra }: ReturnType<typeof odometerGlyphs>) =>
  [...main, ...extra]
    .filter((g) => /\d/.test(g.char))
    .reverse()
    .map((g) =>
      g.spin ? "~" : g.roll === undefined ? "-" : g.roll.toFixed(2),
    );
const STEP = 1e-8;

it("writes the figure's own text, whatever its wheels show", () => {
  for (const value of [0, 0.5, 100.12345678, 31_415.92653589, 1_234_567.891]) {
    for (const perSecond of [0, 3 * STEP, 0.0001, 500]) {
      const glyphs = odometerGlyphs(value, perSecond);
      const digits = balanceDigits(value);
      expect(glyphs.amount).toBe(digits.main);
      expect(text(glyphs.main)).toBe(glyphs.amount);
      expect(text(glyphs.extra)).toBe(digits.extra);
    }
  }
});

it("rests every wheel while the figure holds still", () => {
  expect(rolls(odometerGlyphs(1999.999999995, 0)).every((r) => r === "-")).toBe(
    true,
  );
});

it("turns the last wheel with the figure, and carries like a counter", () => {
  // 3.5 steps past $1.00: the last wheel halfway from 3 to 4, the rest at rest.
  const turning = rolls(odometerGlyphs(1 + 3.5 * STEP, 3 * STEP));
  expect(turning[0]).toBe("3.50");
  expect(turning.slice(1).every((r) => r === "-")).toBe(true);
  // Half a step before 100 steps, at 2 steps a second (a carry of one step): …99 turns over to
  // …100 together, like an odometer.
  const carry = rolls(odometerGlyphs(99.5 * STEP, 2 * STEP));
  expect(carry.slice(0, 3)).toEqual(["9.50", "9.50", "0.50"]);
  expect(carry.slice(3).every((r) => r === "-")).toBe(true);
});

it("turns an upper wheel only just before its digit is due", () => {
  // $10,000 at 5%: about 1,600 steps of the last digit a second.
  const perSecond = (10_000 * 0.05) / (365 * 24 * 3600);
  const speed = perSecond / STEP;
  const dollars = (value: number) => rolls(odometerGlyphs(value, perSecond))[8];
  // Mid-dollar: at rest, never half-turned.
  expect(dollars(10_000.45)).toBe("-");
  // Within CARRY_SECONDS of the next dollar: turning toward it.
  const due = 10_001 - (speed * CARRY_SECONDS * STEP) / 2;
  expect(Number(dollars(due))).toBeCloseTo(0.5, 1);
});

it("spins wheels too fast to read, up or down with the figure, and rolls the rest", () => {
  // 40,000 steps a second: the last four wheels change over 20 times a second.
  const perSecond = 2000 * SPIN_ABOVE * STEP;
  const up = odometerGlyphs(12.345678901, perSecond);
  const wheels = [...up.main, ...up.extra].filter((g) => /\d/.test(g.char));
  const last = wheels.slice(-5);
  expect(last.slice(1).map((g) => g.spin)).toEqual(["up", "up", "up", "up"]);
  expect(last[0].spin).toBeUndefined();
  expect(last.slice(1).every((g) => g.roll === undefined)).toBe(true);
  const down = odometerGlyphs(12.345678901, -perSecond).extra;
  expect(down.at(-1)!.spin).toBe("down");
  // $100 at 5.8%: the last digit turns about 18 times a second, so it rolls.
  const hundred = odometerGlyphs(
    100.001163829,
    (100 * 0.0564) / (365 * 24 * 3600),
  );
  expect(hundred.extra.at(-1)!.spin).toBeUndefined();
  // Still: nothing spins.
  expect(
    odometerGlyphs(12.345678901, 0).extra.every((g) => g.spin === undefined),
  ).toBe(true);
});

it("rolls every digit under the blur cutoff, however briefly it shows", () => {
  // The last wheel just under the cutoff: it rolls, never snaps from digit to digit.
  const fast = odometerGlyphs(12.3456789015, (SPIN_ABOVE - 1) * STEP).extra.at(
    -1,
  )!;
  expect(fast.spin).toBeUndefined();
  expect(fast.roll).toBeDefined();
});

it("rolls a slow digit over for CARRY_SECONDS, long enough to see", () => {
  // $31,416 at 3%: the ten-thousandths digit changes every 3 s or so.
  const perSecond = (31_416 * 0.03) / (365 * 24 * 3600);
  const tenThousandths = (value: number) =>
    odometerGlyphs(value, perSecond).extra[1];
  const due = 31_416.0001;
  // Half its carry before the change: halfway between its digits.
  const half = tenThousandths(due - (perSecond * CARRY_SECONDS) / 2);
  expect(half.roll! % 1).toBeCloseTo(0.5, 1);
  // Before its carry starts: at rest.
  expect(
    tenThousandths(due - perSecond * CARRY_SECONDS * 2).roll,
  ).toBeUndefined();
  expect(CARRY_SECONDS).toBeGreaterThanOrEqual(0.3);
});
