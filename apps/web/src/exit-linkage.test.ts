import { describe, expect, it } from "vitest";
import { ZeroHash, toBeHex } from "ethers";
import type { PoolView } from "@seal-pool/sdk/stark";
import { exitWarnings, EXACT_CREDIT_WARNING, roundDepositSuggestion } from "./exit-linkage";

it("compares the exact position and shares against a synced SealPool deposit", () => {
  const logs: PoolView["logs"] = [{event:"Deposit",positionId:toBeHex(2,32),shares:"73",amount:"1",block:1,leaf:0,index:0,tx:ZeroHash,cm:ZeroHash,hint:ZeroHash}];
  expect(exitWarnings({ logs, position:"0x2", shares:73n })).toEqual([{level:"warning",kind:"privacy",message:EXACT_CREDIT_WARNING}]);
  expect(exitWarnings({ logs, position:"0x3", shares:73n })).toEqual([]);
  expect(exitWarnings({ logs, position:"0x2", shares:72n })).toEqual([]);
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
