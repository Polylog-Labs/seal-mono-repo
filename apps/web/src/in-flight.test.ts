import { describe, expect, it } from "vitest";
import { releasableInFlight } from "./in-flight";

describe("stop waiting for a wallet-sent action", () => {
  const recordedAt = 1_800_000_000;
  const record = (
    overrides: Partial<Parameters<typeof releasableInFlight>[0]> = {},
  ): Parameters<typeof releasableInFlight>[0] => ({
    state: "submitted",
    createdAt: recordedAt * 1000,
    deadline: BigInt(Number.MAX_SAFE_INTEGER),
    notes: [3n],
    via: "wallet",
    ...overrides,
  });
  const now = BigInt(recordedAt + 60);

  it("is offered for a wallet-sent record with no transaction hash that holds notes", () => {
    expect(releasableInFlight(record(), now)).toBe(true);
    expect(releasableInFlight(record({ state: "proved" }), now)).toBe(true);
  });

  it("is not offered once a transaction hash exists, or for relayed records", () => {
    expect(releasableInFlight(record({ transactionHash: "0xabc" }), now)).toBe(
      false,
    );
    expect(releasableInFlight(record({ state: "broadcast" }), now)).toBe(false);
    expect(releasableInFlight(record({ via: "relayer" }), now)).toBe(false);
    expect(releasableInFlight(record({ via: "application" }), now)).toBe(false);
  });

  it("is not offered for a settled, released or lapsed record", () => {
    for (const state of ["mined", "expired", "replaced"] as const)
      expect(releasableInFlight(record({ state }), now)).toBe(false);
    expect(releasableInFlight(record({ notes: [] }), now)).toBe(false);
    // Past the grace period the notes are free already.
    expect(releasableInFlight(record(), BigInt(recordedAt + 601))).toBe(false);
  });
});
