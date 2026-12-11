import { expect, it } from "vitest";
import { mergeAccountOrigin, validateAccountOrigin } from "./account-origin";
import type { AccountVault } from "./types";
const origin = (number: number, chainId = 1) =>
  ({
    createdAt: number * 1000,
    creationBlock: {
      chainId,
      deploymentId: "pool-v1",
      number,
      hash: `0x${"ab".repeat(32)}`,
    },
  }) as AccountVault;
it("preserves the earlier enrollment anchor regardless of merge direction", () => {
  expect(mergeAccountOrigin(origin(10), origin(20))).toEqual(origin(10));
  expect(mergeAccountOrigin(origin(20), origin(10))).toEqual(origin(10));
  expect(mergeAccountOrigin({} as AccountVault, origin(10))).toEqual(
    origin(10),
  );
});
it("rejects incomparable, malformed or incorrectly scoped creation blocks", () => {
  expect(() => mergeAccountOrigin(origin(10), origin(20, 8453))).toThrow(
    "different deployments",
  );
  expect(() =>
    validateAccountOrigin(origin(10), "seal:account:v1:8453:pool-v1:0xabc"),
  ).toThrow("creation block");
  expect(() => validateAccountOrigin(origin(NaN))).toThrow("creation time");
});
