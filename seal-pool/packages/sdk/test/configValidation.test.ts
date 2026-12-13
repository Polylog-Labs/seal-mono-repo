import { describe, expect, it } from "vitest";
import {
  isSupportedLocalFork,
  validateNetworkFeeProfile,
  validateRpcPolicy,
} from "../src/configValidation.js";

describe("local fork identity and fee model", () => {
  it.each([
    [1, 1],
    [1, 31337],
    [1, 31339],
    [8453, 8453],
    [8453, 31338],
  ])("recognizes source %i on chain %i", (source, chain) => {
    expect(isSupportedLocalFork(chain, source)).toBe(true);
  });

  it("keeps fork IDs distinct from the source chains and rejects a cross-network match", () => {
    expect(isSupportedLocalFork(1)).toBe(true);
    expect(isSupportedLocalFork(31337)).toBe(false);
    expect(isSupportedLocalFork(31337, 8453)).toBe(false);
    expect(isSupportedLocalFork(31339, 8453)).toBe(false);
    expect(isSupportedLocalFork(31338, 1)).toBe(false);
    expect(isSupportedLocalFork(11155111)).toBe(false);
    expect(isSupportedLocalFork(1, Number.NaN)).toBe(false);
  });

  it.each([1n, 31337n, 31339n, 11155111n])(
    "rejects an OP oracle on Ethereum chain %s",
    (chainId) => {
      const profile = { chainId, model: "ethereum" } as const;
      validateNetworkFeeProfile(profile);
      expect(() =>
        validateNetworkFeeProfile({
          ...profile,
          gasPriceOracle: "0x420000000000000000000000000000000000000F",
        }),
      ).toThrow("Unexpected gas price oracle");
    },
  );
});

describe("RPC continuity", () => {
  const checkpoint = { number: 0, hash: "0x" + "ab".repeat(32) };
  const policy = {
    checkpoint,
    maxHeadAgeSeconds: 0,
    maxHeadLagBlocks: 0,
    requestTimeoutMs: 1,
  };

  it("accepts the strictest age and lag limits and a positive timeout", () => {
    validateRpcPolicy(policy);
  });

  it.each([
    { checkpoint: { ...checkpoint, number: -1 } },
    { checkpoint: { ...checkpoint, number: Number.MAX_SAFE_INTEGER + 1 } },
    { checkpoint: { ...checkpoint, hash: "0x" + "ab".repeat(31) } },
    { checkpoint: { ...checkpoint, hash: "0x" + "gg".repeat(32) } },
    { maxHeadAgeSeconds: -1 },
    { maxHeadAgeSeconds: Number.NaN },
    { maxHeadLagBlocks: -1 },
    { maxHeadLagBlocks: 0.5 },
    { requestTimeoutMs: 0 },
    { requestTimeoutMs: Infinity },
  ])("rejects an invalid continuity field %j", (change) => {
    expect(() => validateRpcPolicy({ ...policy, ...change })).toThrow(
      "Invalid RPC continuity policy",
    );
  });
});
