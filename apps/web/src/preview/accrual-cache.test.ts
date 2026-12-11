import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  followedDemoAccrual,
  readDemoAccrual,
  saveDemoAccrual,
  demoAccrualKey,
} from "./accrual-cache";
import { SimulatedBalanceDisplay } from "../balance-display";
import {
  newDemoAccount,
  parseDemoAccount,
  saveDemoAccount,
  readDemoAccount,
} from "./account-cache";
import { applyDemoOperation } from "./demo";
const now = 1_800_000_000_000;
const year = 365 * 86400000;
const quote = {
  balance: 31415.9,
  apr: 0.045,
  fetchedAt: now,
  holdingsKey: "start",
};
let storage: Map<string, string>;
const writes = vi.fn();
beforeEach(() => {
  storage = new Map();
  writes.mockClear();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      writes(key, value);
      storage.set(key, value);
    },
  });
});
afterEach(() => vi.unstubAllGlobals());
const resume = (scope: string, time: number, q = quote) => {
  const saved = readDemoAccrual(scope, q, time);
  return new SimulatedBalanceDisplay(saved, saved.value);
};
it("computes a year away from one anchor, without timer or display writes", () => {
  saveDemoAccrual("eth:account", { ...quote, value: quote.balance });
  const model = resume("eth:account", now + year);
  expect(model.value(now + year)).toBeCloseTo(
    quote.balance * Math.exp(0.045),
    8,
  );
  for (let i = 1; i < 100; i++) model.value(now + i * year);
  expect(writes).toHaveBeenCalledTimes(1);
  saveDemoAccrual("eth:account", model.snapshot());
  expect(writes).toHaveBeenCalledTimes(1);
  expect(resume("base:account", now + year).value(now + year)).toBe(
    quote.balance,
  );
});
it("applies a new rate only forward and keeps earnings through a reload", () => {
  const model = new SimulatedBalanceDisplay(quote);
  model.update({ ...quote, apr: 0.02 }, now + year);
  saveDemoAccrual("account", model.snapshot());
  expect(resume("account", now + 2 * year).value(now + 2 * year)).toBeCloseTo(
    quote.balance * Math.exp(0.065),
    8,
  );
});
it("handles withdrawals, full exits, resets and backwards clocks", () => {
  const model = new SimulatedBalanceDisplay(quote);
  model.update({ ...quote, balance: quote.balance / 2 }, now + year);
  expect(model.value(now + year)).toBeCloseTo(
    (quote.balance * Math.exp(0.045)) / 2,
    8,
  );
  model.update({ ...quote, balance: 0 }, now + year);
  expect(model.value(now + 2 * year)).toBe(0);
  model.update({ ...quote, holdingsKey: "reset" }, now + 2 * year);
  expect(model.value(now)).toBe(quote.balance);
  saveDemoAccrual("account", model.snapshot());
  expect(
    resume("account", now, { ...quote, holdingsKey: "reset" }).value(now),
  ).toBe(quote.balance);
});
it("reads only the selected cache namespace", () => {
  storage.set(
    "unrelated:accrual:eth:account",
    JSON.stringify({ principal: 12500, value: 12501.25, savedAt: now - year }),
  );
  storage.set(
    "unrelated:balance:eth:account",
    JSON.stringify({ ...quote, value: 99999 }),
  );
  expect(resume("eth:account", now).value(now)).toBe(quote.balance);
});
it("ignores malformed anchors and different principal or reset identity", () => {
  for (const value of [
    "{",
    "null",
    "[]",
    JSON.stringify({ ...quote, value: -1 }),
    JSON.stringify({ ...quote, apr: "1", value: 31416 }),
    JSON.stringify({ ...quote, holdingsKey: "old", value: 31416 }),
    JSON.stringify({ ...quote, balance: 1, value: 31416 }),
  ]) {
    storage.set(demoAccrualKey("account"), value);
    expect(resume("account", now).value(now)).toBe(quote.balance);
  }
});
it("saves settled transfers and precise token integers per network", () => {
  const saved = newDemoAccount(["USDC", "USDT"], false, now);
  saved.account = applyDemoOperation(
    saved.account,
    { kind: "receive", transferId: "welcome" },
    "claim",
    now,
  );
  saveDemoAccount("ethereum", saved);
  expect(readDemoAccount("ethereum", ["USDC", "USDT"])).toEqual(saved);
  expect(readDemoAccount("base", ["USDC"])).toBeUndefined();
  expect(readDemoAccount("ethereum", ["USDC"])).toBeUndefined();
  expect(() =>
    applyDemoOperation(
      readDemoAccount("ethereum", ["USDC", "USDT"])!.account,
      { kind: "receive", transferId: "welcome" },
      "again",
      now,
    ),
  ).toThrow(/settled/);
  expect(parseDemoAccount('{"version":1}', ["USDC"])).toBeUndefined();
});
it("reopens a sandbox position with more than 256 separate deposits", () => {
  const saved = newDemoAccount(["USDC"], true, now);
  saved.account.balances.USDC = 257n;
  saved.account.notes = { "USDC:aave": Array<bigint>(257).fill(1n) };
  saveDemoAccount("many-deposits", saved);
  expect(readDemoAccount("many-deposits", ["USDC"])).toEqual(saved);

  const previous = JSON.stringify({ ...saved, version: 1 }, (_, value) =>
    typeof value === "bigint" ? value.toString() : value,
  );
  expect(parseDemoAccount(previous, ["USDC"])).toBeUndefined();
});

it("starts both networks at $31,415.926535 and supports blocked storage", () => {
  for (const symbols of [["USDC"] as const, ["USDC", "USDT"] as const]) {
    const state = newDemoAccount([...symbols], false, now);
    expect(state.account.balances.USDC + state.account.balances.USDT).toBe(
      31_415_926_535n,
    );
  }
  vi.stubGlobal("localStorage", {
    getItem: () => {
      throw Error("blocked");
    },
    setItem: () => {
      throw Error("quota");
    },
  });
  expect(resume("account", now).value(now)).toBe(quote.balance);
  expect(() =>
    saveDemoAccrual("account", { ...quote, value: quote.balance }),
  ).not.toThrow();
  expect(() =>
    saveDemoAccount("account", newDemoAccount(["USDC"])),
  ).not.toThrow();
});
it("keeps earning from now when a saved anchor is in the future", () => {
  // Saved with a clock a year ahead: resuming must not freeze for a year.
  saveDemoAccrual("account", {
    ...quote,
    fetchedAt: now + year,
    value: quote.balance + 10,
  });
  const model = resume("account", now);
  expect(model.value(now)).toBeCloseTo(quote.balance + 10, 8);
  expect(model.value(now + 60_000)).toBeGreaterThan(quote.balance + 10);
});

it("follows another tab's anchor only for the same holdings at the same rate", () => {
  const value = quote.balance + 1.25;
  saveDemoAccrual("eth:account", { ...quote, value });
  expect(followedDemoAccrual("eth:account", quote)?.value).toBe(value);
  // Another account's tab (other holdings), or rates read at another time (another rate): this
  // figure keeps its own, instead of falling back to the principal or re-anchoring in turn.
  expect(
    followedDemoAccrual("eth:account", { ...quote, holdingsKey: "other" }),
  ).toBeUndefined();
  expect(
    followedDemoAccrual("eth:account", { ...quote, apr: 0.046 }),
  ).toBeUndefined();
});
