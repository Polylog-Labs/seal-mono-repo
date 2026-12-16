import { expect, it } from "vitest";
import {
  BalanceDisplay,
  SimulatedBalanceDisplay,
  balanceDigits,
  compactDigits,
  type BalanceQuote,
} from "./balance-display";
import { extrapolate } from "./math";
const initial: BalanceQuote = {
  balance: 25000,
  apr: 0.045,
  fetchedAt: 0,
  holdingsKey: "alice:shares-1",
};

it("keeps a yield refresh continuous and catches up without backwards ticks", () => {
  const display = new BalanceDisplay(initial);
  const before = display.value(6000);
  const next = {
    ...initial,
    balance: extrapolate(initial.balance, initial.apr, 4),
    fetchedAt: 6000,
  };
  display.update(next, 6000);
  expect(display.value(6000)).toBe(before);
  let previous = before;
  for (let t = 6016; t < 11000; t += 16) {
    const value = display.value(t);
    expect(value).toBeGreaterThanOrEqual(previous);
    expect(value - previous).toBeLessThan(0.000002);
    previous = value;
  }
  expect(display.value(11000)).toBe(extrapolate(next.balance, next.apr, 5));
});

it("shows principal changes, account switches and material losses immediately", () => {
  for (const next of [
    { ...initial, balance: 50000, holdingsKey: "alice:shares-2" },
    { ...initial, balance: 1000, holdingsKey: "bob:shares-1" },
    { ...initial, balance: 24999 },
    { ...initial, balance: 0, holdingsKey: "locked" },
  ]) {
    const display = new BalanceDisplay(initial);
    display.update({ ...next, fetchedAt: 6000 }, 6000);
    expect(display.value(6000)).toBe(next.balance);
  }
});

it("keeps the displayed estimate running between five-minute checks, while zero yield stays flat", () => {
  const display = new BalanceDisplay(initial);
  expect(display.value(300000)).toBeGreaterThan(display.value(60000));
  expect(display.value(600000)).toBeGreaterThan(display.value(300000));
  expect(display.value(600000)).toBe(
    extrapolate(initial.balance, initial.apr, 600, Infinity),
  );
  // The general-purpose extrapolation remains capped; only the display opts out.
  expect(extrapolate(initial.balance, initial.apr, 600)).toBe(
    extrapolate(initial.balance, initial.apr, 30),
  );
  display.update({ ...initial, balance: 24000, fetchedAt: 600000 }, 600000);
  expect(display.value(600000)).toBe(24000);
  display.update({ ...initial, apr: 0, fetchedAt: 700000 }, 700000);
  expect(display.value(900000)).toBe(initial.balance);
});

it("rounds cents and extra digits together at a carry boundary", () => {
  expect(balanceDigits(9.999999999)).toEqual({
    main: "$10.00",
    extra: "000000",
  });
  expect(balanceDigits(25000.01234567)).toEqual({
    main: "$25,000.01",
    extra: "234567",
  });
  expect(balanceDigits(0)).toEqual({ main: "$0.00", extra: "000000" });
});

it("keeps simulated earnings moving past the live-account freshness cap", () => {
  const display = new SimulatedBalanceDisplay(initial);
  expect(display.value(60000)).toBeGreaterThan(display.value(30000));
  const accrued = display.value(60000);
  display.update({ ...initial, apr: 0.02 }, 60000);
  expect(display.value(60000)).toBe(accrued);
  expect(display.value(120000)).toBeGreaterThan(accrued);
  display.update({ ...initial, apr: 0 }, 120000);
  expect(display.value(180000)).toBe(display.value(120000));
  display.update({ ...initial, balance: 0 }, 180000);
  expect(display.value(240000)).toBe(0);
  display.update({ ...initial, holdingsKey: "reset" }, 240000);
  expect(display.value(240000)).toBe(initial.balance);
});

it("shows a net borrowing cost decreasing the portfolio estimate", () => {
  const display = new SimulatedBalanceDisplay({
    balance: 1500,
    apr: -0.1,
    fetchedAt: 0,
    holdingsKey: "margin",
  });
  expect(display.value(60_000)).toBeLessThan(1500);
  const before = display.value(60_000);
  display.update(
    { balance: 1500, apr: -0.2, fetchedAt: 60_000, holdingsKey: "margin" },
    60_000,
  );
  expect(display.value(60_000)).toBe(before);
  expect(display.value(120_000)).toBeLessThan(before);
});

it("resumes deposit yield after closing a position with net borrowing costs", () => {
  for (const proceeds of [0, 6100]) {
    const display = new SimulatedBalanceDisplay(initial);
    const deposited = display.value(3000);
    expect(deposited).toBeGreaterThan(initial.balance);
    display.update({ ...initial, balance: 28500, apr: -0.15 }, 3000);
    const opened = display.value(3000);
    const beforeClose = display.value(6000);
    expect(beforeClose).toBeLessThan(opened);
    display.update({ ...initial, balance: initial.balance + proceeds }, 6000);
    const closed = display.value(6000);
    expect(display.snapshot().apr).toBe(initial.apr);
    expect(display.value(9000)).toBeGreaterThan(closed);
    const snapshot = display.snapshot();
    const reloaded = new SimulatedBalanceDisplay(snapshot, snapshot.value);
    expect(reloaded.value(12000)).toBeGreaterThan(reloaded.value(9000));
  }
});

it("shows monotonically increasing digits at a large positive-yield balance", () => {
  const display = new SimulatedBalanceDisplay({
    balance: 765863.35,
    apr: 0.045,
    fetchedAt: 0,
    holdingsKey: "example",
  });
  const amount = (value: number) => {
    const { main, extra } = balanceDigits(value);
    return Number((main + extra).replace(/[^\d.]/g, ""));
  };
  let previous = amount(display.value(0));
  for (let t = 16; t <= 3000; t += 16) {
    const next = amount(display.value(t));
    expect(next).toBeGreaterThanOrEqual(previous);
    previous = next;
  }
  expect(previous).toBeGreaterThan(765863.35);
});

it.each([
  [100.00000009, "$100.00000010"],
  [100.00000099, "$100.00000100"],
  [100.00000999, "$100.00001000"],
  [100.00009999, "$100.00010000"],
  [100.00099999, "$100.00100000"],
  [100.00999999, "$100.01000000"],
  [100.09999999, "$100.10000000"],
  [100.99999999, "$101.00000000"],
  [999.99999999, "$1,000.00000000"],
] as const)(
  "carries yield from %s into the next decimal place",
  (value, expected) => {
    const digits = balanceDigits(value + 0.00000001);
    expect(digits.main + digits.extra).toBe(expected);
  },
);

it("waits for subprecision yield to accumulate instead of inventing a tick", () => {
  const display = new BalanceDisplay({ ...initial, balance: 0.01, apr: 0.03 });
  const text = (time: number) => {
    const digits = balanceDigits(display.value(time));
    return digits.main + digits.extra;
  };
  expect(text(0)).toBe("$0.01000000");
  expect(text(300_000)).toBe("$0.01000000");
  expect(text(600_000)).toBe("$0.01000001");
});

it("a compact amount keeps the same cents and distinguishes dust from zero", () => {
  expect(compactDigits(0).main).toBe("$0.00");
  expect(compactDigits(0.000001).main).toBe("<$0.01");
  expect(compactDigits(0.009999).main).toBe("<$0.01");
  expect(compactDigits(0.01).main).toBe("$0.01");
  expect(compactDigits(1e21).main).toBe("$1,000,000,000,000,000,000,000.00");
  expect(compactDigits(Number.NaN).main).toBe("—");
  for (const value of [5.019, 2000, 34567899.899999]) {
    expect(compactDigits(value).main).toBe(balanceDigits(value).main);
  }
});

it("shows sub-cent growth only for a live amount and carries into the same cents", () => {
  const display = new BalanceDisplay({
    ...initial,
    balance: 1488,
    apr: 0.05,
    fetchedAt: 0,
  });
  const start = compactDigits(display.value(0), true);
  const next = compactDigits(display.value(1000), true);
  expect(start.main).toBe("$1,488.00");
  expect(next.main).toBe(start.main);
  expect(Number(next.extra)).toBeGreaterThan(Number(start.extra));
  expect(compactDigits(9.999999999, true)).toEqual({
    main: "$10.00",
    extra: "000000",
  });
  expect(compactDigits(1488).extra).toBe("");
  expect(compactDigits(0, true).extra).toBe("");
  expect(compactDigits(0.001, true)).toEqual({ main: "<$0.01", extra: "" });
  expect(compactDigits(NaN, true).extra).toBe("");
});
