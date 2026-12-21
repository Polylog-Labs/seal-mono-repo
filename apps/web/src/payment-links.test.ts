import { describe, expect, it } from "vitest";
import {
  LINK_DEFAULT_MINUTES,
  linkExpiry,
  linkExpiryError,
  linkCapError,
} from "./payment-links";

it("limits bearer links per asset", () => {
  expect(linkCapError("ETH", "0.5")).toBeUndefined();
  expect(linkCapError("ETH", "0.500000000000000001")).toContain("0.5 ETH");
  expect(linkCapError("USDC", "1001")).toContain("1000 USDC");
});

describe("how long a link works", () => {
  it("defaults to a week and takes an hour to 30 days", () => {
    expect(LINK_DEFAULT_MINUTES).toBe(7 * 1440);
    expect(linkExpiryError(60)).toBeUndefined();
    expect(linkExpiryError(30 * 1440)).toBeUndefined();
    expect(linkExpiryError(59)).toBe("A link must work for at least 1 hour.");
    expect(linkExpiryError(0)).toBe("A link must work for at least 1 hour.");
    expect(linkExpiryError(Number.NaN)).toBe(
      "A link must work for at least 1 hour.",
    );
    expect(linkExpiryError(30 * 1440 + 1)).toBe(
      "A link can work for at most 30 days.",
    );
  });

  it("expires that many minutes from now", () => {
    expect(linkExpiry(90, 1_000)).toBe(1_000 + 90 * 60_000);
    expect(linkExpiry(LINK_DEFAULT_MINUTES, 0)).toBe(7 * 86_400_000);
  });
});
