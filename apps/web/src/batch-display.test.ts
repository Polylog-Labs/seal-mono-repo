import { expect, it } from "vitest";
import { savedShareDisplayValue } from "./batch";
import type { TokenState } from "./types";

it("values a share balance at its last confirmed price", () => {
  const state = { shares: 100n, balance: 200n } as TokenState;
  expect(savedShareDisplayValue(state, 3n)).toBe(6n);
  expect(() => savedShareDisplayValue(state, -1n)).toThrow();
});
