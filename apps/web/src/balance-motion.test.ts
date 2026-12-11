import { expect, it } from "vitest";
import { BalanceDisplay, balanceDigits } from "./balance-display";
import {
  SETTLE_MS,
  SYNC_CREEP_PER_SECOND,
  moveFigure,
  rateOf,
  type BalanceFigure,
  type Moment,
} from "./balance-motion";

const saved: BalanceFigure = {
  balance: 2000,
  live: null,
  apr: 0.05,
  syncing: true,
  reduced: false,
};
/** A moment when both clocks read `t`. */
const at = (t: number): Moment => ({ wall: t, frame: t });
const live = (balance: number, fetchedAt: number) =>
  new BalanceDisplay({ balance, apr: 0.05, fetchedAt, holdingsKey: "a" });

it("creeps the last digits while a sync confirms saved figures, never the cents", () => {
  const creep = moveFigure(null, saved, at(0));
  expect(creep.value(at(0))).toBe(2000);
  expect(creep.moving(at(60_000))).toBe(true);
  expect(rateOf(creep, at(1000))).toBeCloseTo(SYNC_CREEP_PER_SECOND, 12);
  expect(creep.value(at(10_000))).toBeCloseTo(
    2000 + 10 * SYNC_CREEP_PER_SECOND,
  );
  expect(balanceDigits(creep.value(at(10 * 60_000))).main).toBe("$2,000.00");
  // Unchanged figures keep the same creep.
  expect(moveFigure(creep, saved, at(5000))).toBe(creep);
});

it("holds still without a sync, without a balance, or for reduced motion", () => {
  for (const figure of [
    { ...saved, syncing: false },
    { ...saved, balance: 0 },
    { ...saved, reduced: true },
  ]) {
    const still = moveFigure(null, figure, at(0));
    expect(still.value(at(60_000))).toBe(figure.balance);
    expect(still.moving(at(0))).toBe(false);
  }
});

it("rolls from the creep to the synced figure, up or down, within a second", () => {
  expect(SETTLE_MS).toBeGreaterThanOrEqual(500);
  expect(SETTLE_MS).toBeLessThanOrEqual(1000);
  for (const balance of [2050, 1900]) {
    const creep = moveFigure(null, saved, at(0));
    const synced = live(balance, 4000);
    const roll = moveFigure(creep, { ...saved, live: synced }, at(4000));
    // Continuous where the creep left off.
    expect(roll.value(at(4000))).toBe(creep.value(at(4000)));
    let previous = roll.value(at(4000));
    for (let t = 4016; t < 4000 + SETTLE_MS; t += 16) {
      const value = roll.value(at(t));
      expect(Math.min(previous, value)).toBeGreaterThanOrEqual(
        Math.min(2000, balance) - 1e-4,
      );
      expect(Math.max(previous, value)).toBeLessThanOrEqual(
        Math.max(2000, balance) + 1e-4,
      );
      previous = value;
    }
    // Then exactly the live estimate, at its own speed.
    const end = 4000 + SETTLE_MS;
    expect(roll.value(at(end))).toBe(synced.value(end));
    expect(roll.value(at(end + 5000))).toBe(synced.value(end + 5000));
    const frame = 1000 / 60;
    const speed =
      ((synced.value(end + 5000) - synced.value(end + 5000 - frame)) * 1000) /
      frame;
    expect(rateOf(roll, at(end + 5000))).toBeCloseTo(speed, 9);
  }
});

it("rolls back from the creep when a sync ends without a confirmed figure", () => {
  const creep = moveFigure(null, saved, at(0));
  const roll = moveFigure(creep, { ...saved, syncing: false }, at(30_000));
  expect(roll.value(at(30_000))).toBe(creep.value(at(30_000)));
  expect(roll.value(at(30_000 + SETTLE_MS))).toBe(2000);
  expect(roll.moving(at(30_000 + SETTLE_MS))).toBe(false);
});

it("a roll in progress carries on, and a new figure mid-roll rolls on from where it is", () => {
  const creep = moveFigure(null, saved, at(0));
  const synced = live(2050, 1000);
  const figure = { ...saved, live: synced };
  const roll = moveFigure(creep, figure, at(1000));
  expect(moveFigure(roll, figure, at(1200))).toBe(roll);
  const faster = moveFigure(roll, { ...figure, apr: 0.06 }, at(1400));
  expect(faster).not.toBe(roll);
  expect(faster.value(at(1400))).toBe(roll.value(at(1400)));
});

it("without what was shown (the first paint, another account), a new figure shows at once", () => {
  const first = live(2000, 0);
  const following = moveFigure(null, { ...saved, live: first }, at(0));
  const second = live(5000, 1000);
  const next = moveFigure(following, { ...saved, live: second }, at(1000));
  expect(next.value(at(1000))).toBe(second.value(1000));
  // A finished roll is the live figure: later changes show at once too.
  const roll = moveFigure(
    moveFigure(null, saved, at(0)),
    { ...saved, live: first },
    at(0),
  );
  const after = moveFigure(
    roll,
    { ...saved, live: second },
    at(SETTLE_MS + 1000),
  );
  expect(after.value(at(SETTLE_MS + 1000))).toBe(
    second.value(SETTLE_MS + 1000),
  );
});

it("skips the roll for reduced motion", () => {
  const creep = moveFigure(null, saved, at(0));
  const synced = live(2050, 1000);
  const next = moveFigure(
    creep,
    { ...saved, live: synced, reduced: true },
    at(1000),
  );
  expect(next.value(at(1000))).toBe(synced.value(1000));
});

it("times the creep and the roll by frames, so a frozen date never stalls them", () => {
  const wall = 4000;
  const creep = moveFigure(null, saved, { wall, frame: 0 });
  expect(creep.value({ wall, frame: 10_000 })).toBeCloseTo(
    2000 + 10 * SYNC_CREEP_PER_SECOND,
  );
  const synced = live(2050, wall);
  const roll = moveFigure(
    creep,
    { ...saved, live: synced },
    { wall, frame: 10_000 },
  );
  const end = { wall, frame: 10_000 + SETTLE_MS };
  expect(roll.value(end)).toBe(synced.value(wall));
  expect(moveFigure(roll, { ...saved, live: synced }, end)).not.toBe(roll);
});

it("lands a roll within SETTLE_MS however often its figure is replaced", () => {
  const creep = moveFigure(null, saved, at(0));
  let motion = moveFigure(
    creep,
    { ...saved, live: live(2050, 1000) },
    at(1000),
  );
  // A new live estimate every frame, as a re-rendering page would give it.
  for (let t = 1016; t <= 1000 + SETTLE_MS; t += 16)
    motion = moveFigure(motion, { ...saved, live: live(2050, 1000) }, at(t));
  const end = 1000 + SETTLE_MS;
  expect(motion.value(at(end))).toBeCloseTo(live(2050, 1000).value(end), 9);
  expect(
    moveFigure(
      motion,
      { ...saved, live: live(2050, 1000) },
      at(end + 16),
    ).value(at(end + 16)),
  ).toBeCloseTo(live(2050, 1000).value(end + 16), 9);
});

it("rolls a jump in the live figure from what was shown, up or down, within SETTLE_MS", () => {
  for (const next of [2750, 1250]) {
    // A live figure, then a price move or a deposit: the estimate takes it at once.
    const model = live(2000, 0);
    const figure = { ...saved, syncing: false, live: model };
    const following = moveFigure(null, figure, at(0));
    const shown = {
      value: following.value(at(5000)),
      perSecond: rateOf(following, at(5000)),
    };
    model.update(
      { balance: next, apr: 0.05, fetchedAt: 5000, holdingsKey: "a" },
      5000,
    );
    const roll = moveFigure(following, figure, at(5000), shown);
    // On screen it starts where it was, passes between, and lands on the new figure.
    expect(roll.value(at(5000))).toBeCloseTo(shown.value, 9);
    const mid = roll.value(at(5000 + SETTLE_MS / 2));
    expect(mid).toBeGreaterThan(Math.min(2000, next));
    expect(mid).toBeLessThan(Math.max(2000, next));
    const end = 5000 + SETTLE_MS;
    expect(roll.value(at(end))).toBe(model.value(end));
    expect(roll.moving(at(end + 1000))).toBe(true);
    // Under reduced motion it shows at once.
    const instant = moveFigure(
      following,
      { ...figure, reduced: true },
      at(5000),
      shown,
    );
    expect(instant.value(at(5000))).toBe(model.value(5000));
  }
});

it("doesn't roll a change too small to see", () => {
  const model = live(2000, 0);
  const figure = { ...saved, syncing: false, live: model };
  const following = moveFigure(null, figure, at(0));
  const shown = { value: following.value(at(1000)) + 1e-9, perSecond: 0 };
  expect(moveFigure(following, figure, at(1000), shown)).toBe(following);
});
