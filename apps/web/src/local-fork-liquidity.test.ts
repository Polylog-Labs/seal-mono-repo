import { expect, it } from "vitest";
import type { Contract } from "ethers";
import { warmLocalForkLiquidity } from "./local-fork-liquidity";

it("warms initialized ticks across a negative bitmap boundary without mutating the pool", async () => {
  const words: number[] = [],
    ticks: number[] = [];
  const pool = {
    tickSpacing: async () => 1,
    tickBitmap: async (word: number) => {
      words.push(word);
      return word === -1 ? (1n << 254n) | (1n << 255n) : 2n;
    },
    ticks: async (tick: number) => {
      ticks.push(tick);
    },
  };
  await warmLocalForkLiquidity(pool as unknown as Contract, -2, 1n << 96n);
  expect(words.sort((a, b) => a - b)).toEqual([-1, 0]);
  expect(ticks.sort((a, b) => a - b)).toEqual([-2, -1, 1]);
});
