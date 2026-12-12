import { describe, expect, it } from "vitest";
import * as utils from "ethers";
import config from "../public/preview-config.json";

describe("hosted public rate configuration", () => {
  it("uses valid checksummed Aave and token addresses for wallet-free reads", () => {
    // Invalid mixed-case addresses throw before any RPC request is sent.
    for (const address of [
      config.aavePool,
      ...config.tokens.map((t) => t.address),
    ]) {
      expect(utils.getAddress(address)).toBe(address);
    }
    expect(config.chainId).toBe(1);
    expect(config.preview).toBe(true);
  });
});
