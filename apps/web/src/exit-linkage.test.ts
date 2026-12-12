import { describe, expect, it } from "vitest";
import { ZeroHash, toBeHex } from "ethers";
import type { PoolView } from "@seal-pool/sdk/stark";
import { exitMaximum, exitWarnings, EXACT_CREDIT_WARNING, roundDepositSuggestion, roundDown } from "./exit-linkage";

it("compares the exact position and shares against a synced SealPool deposit", () => {
  const logs: PoolView["logs"] = [{event:"Deposit",positionId:toBeHex(2,32),shares:"73",amount:"1",block:1,leaf:0,index:0,tx:ZeroHash,cm:ZeroHash,hint:ZeroHash}];
  expect(exitWarnings({ logs, position:"0x2", shares:73n })).toEqual([{level:"warning",kind:"privacy",message:EXACT_CREDIT_WARNING}]);
  expect(exitWarnings({ logs, position:"0x3", shares:73n })).toEqual([]);
  expect(exitWarnings({ logs, position:"0x2", shares:72n })).toEqual([]);
});
describe("Max on a public exit", () => {
  it("leaves 0.1–1% behind and rounds to three significant digits", () => {
    const balance = 1_234_567_891n;
    for (const r of [0, 0.25, 0.5, 0.999999]) {
      const taken = exitMaximum(balance, () => r);
      expect(taken).toBeLessThan(balance);
      expect(taken).toBeLessThanOrEqual(balance - balance / 1000n);
      expect(taken).toBeGreaterThanOrEqual((balance * 98n) / 100n);
      expect(roundDown(taken, 3)).toBe(taken);
    }
    // The least dust: 0.1% of the balance, then rounded down.
    expect(exitMaximum(1_000_000_000n, () => 0)).toBe(999_000_000n);
    expect(exitMaximum(1_000_000_000n, () => 0.999999)).toBe(990_000_000n);
    // Never the exact balance, even when it is already round.
    expect(exitMaximum(1_000n, () => 0)).toBe(999n);
    expect(exitMaximum(1n, () => 0)).toBe(0n);
    expect(exitMaximum(0n)).toBe(0n);
  });

  it("varies with the random draw", () => {
    const draws = new Set(
      [0, 0.2, 0.4, 0.6, 0.8].map((r) => exitMaximum(10_000_000_000n, () => r)),
    );
    expect(draws.size).toBeGreaterThan(1);
  });
});

describe("round deposits", () => {
  it("suggests the amount rounded down to two significant digits", () => {
    expect(roundDepositSuggestion(1_234_560_000n)).toBe(1_200_000_000n);
    expect(roundDepositSuggestion(1_200_000_000n)).toBeUndefined();
    expect(roundDepositSuggestion(98_765n)).toBe(98_000n);
    expect(roundDepositSuggestion(7n)).toBeUndefined();
    expect(roundDepositSuggestion(0n)).toBeUndefined();
  });
});
