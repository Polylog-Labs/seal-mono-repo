import { expect, it } from "vitest";
import {
  readFinalityHeads,
  inclusionFinality,
  type FinalityRpc,
} from "../src/finality.js";
const block = (number: number) => ({
  number,
  hash: `0x${number.toString(16).padStart(64, "0")}`,
  timestamp: number,
});
it("classifies canonical finalized and safe heads without a confirmation-count shortcut", async () => {
  const rpc: FinalityRpc = {
    getBlock: async (tag) =>
      block(tag === "safe" ? 120 : tag === "finalized" ? 100 : tag),
  };
  const heads = await readFinalityHeads(rpc, 200);
  expect(inclusionFinality(99, heads)).toBe("finalized");
  expect(inclusionFinality(110, heads)).toBe("safe");
  expect(inclusionFinality(121, heads)).toBe("included");
});
it("unavailable, changed, ahead-of-snapshot and contradictory tags cannot assert finality", async () => {
  const unavailable: FinalityRpc = {
    getBlock: async () => {
      throw new Error("unsupported tag");
    },
  };
  expect(inclusionFinality(1, await readFinalityHeads(unavailable))).toBe(
    "included",
  );
  const changed: FinalityRpc = {
    getBlock: async (tag) =>
      typeof tag === "string"
        ? block(100)
        : { ...block(100), hash: `0x${"a".repeat(64)}` },
  };
  expect(inclusionFinality(1, await readFinalityHeads(changed))).toBe(
    "included",
  );
  const normal: FinalityRpc = {
    getBlock: async (tag) => block(typeof tag === "string" ? 100 : tag),
  };
  expect(inclusionFinality(1, await readFinalityHeads(normal, 99))).toBe(
    "included",
  );
  const reversed: FinalityRpc = {
    getBlock: async (tag) =>
      block(tag === "finalized" ? 101 : tag === "safe" ? 100 : tag),
  };
  expect(await readFinalityHeads(reversed)).toEqual({});
});
