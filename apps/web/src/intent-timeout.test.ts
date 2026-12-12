import { afterEach, expect, it, vi } from "vitest";
import {
  bucketDeadline,
  deadlineBucketSeconds,
  intentDeadline,
  intentProofExpiration,
  intentTimeoutMinutes,
  intentTimeoutSeconds,
  loopIntentTimeoutSeconds,
  NO_TIMEOUT_DEADLINE,
  setIntentTimeoutMinutes,
} from "./intent-timeout";
function storage() {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  });
}
afterEach(() => vi.unstubAllGlobals());
it("defaults proofs and signed actions to 30 minutes", () => {
  storage();
  expect(intentTimeoutSeconds()).toBe(1800);
  expect(loopIntentTimeoutSeconds()).toBe(1800);
  // 30 minutes on the five-minute grid: 2800 rounds down to 2700.
  expect(intentDeadline(1000)).toBe(2700n);
  expect(intentProofExpiration(intentDeadline(1000))).toBe(2700n);
});
it("persists custom timeouts and uses the circuit's zero sentinel for no timeout", () => {
  storage();
  setIntentTimeoutMinutes(75);
  expect(intentTimeoutMinutes()).toBe(75);
  // 75 minutes on the fifteen-minute grid.
  expect(intentDeadline(1000)).toBe(5400n);
  expect(loopIntentTimeoutSeconds()).toBe(3300);
  setIntentTimeoutMinutes(0);
  expect(intentDeadline(1000)).toBe(NO_TIMEOUT_DEADLINE);
  expect(intentProofExpiration(intentDeadline(1000))).toBe(0n);
  expect(loopIntentTimeoutSeconds()).toBe(3300);
  expect(() => setIntentTimeoutMinutes(-1)).toThrow();
  expect(() => setIntentTimeoutMinutes(0.5)).toThrow();
});
it("gives relayed actions ten minutes by default and never no timeout", async () => {
  const { relayedTimeoutSeconds, savedIntentTimeoutMinutes } = await import(
    "./intent-timeout"
  );
  storage();
  expect(savedIntentTimeoutMinutes()).toBeUndefined();
  expect(relayedTimeoutSeconds()).toBe(600);
  // "No timeout" applies to the user's own wallet only.
  setIntentTimeoutMinutes(0);
  expect(relayedTimeoutSeconds()).toBe(600);
  expect(intentDeadline(1000)).toBe(NO_TIMEOUT_DEADLINE);
  // A shorter limit applies; a longer one stops at what relayers accept.
  setIntentTimeoutMinutes(5);
  expect(relayedTimeoutSeconds()).toBe(300);
  setIntentTimeoutMinutes(90);
  expect(relayedTimeoutSeconds()).toBe(600);
  setIntentTimeoutMinutes(30);
  expect(relayedTimeoutSeconds()).toBe(600);
});

it("never asks a relayer for longer than it keeps a request open", async () => {
  const { relayedLifetime, MAX_RELAYED_TIMEOUT_SECONDS } = await import(
    "./intent-timeout"
  );
  expect(MAX_RELAYED_TIMEOUT_SECONDS).toBe(600);
  expect([60, 600, 601, 1800, 3300, 3600].map(relayedLifetime)).toEqual([
    60, 600, 600, 600, 600, 600,
  ]);
});

it("puts deadlines on a shared grid, never later than allowed unless half the lifetime would go", () => {
  expect(
    [300, 600, 601, 3600, 3601, 86400, 86401].map(deadlineBucketSeconds),
  ).toEqual([60, 60, 300, 300, 900, 900, 3600]);
  // Two actions a few seconds apart get the same deadline.
  expect(bucketDeadline(1_000_017, 1800)).toBe(bucketDeadline(1_000_049, 1800));
  for (const [start, lifetime] of [
    [1_000_017, 60],
    [1_000_017, 300],
    [1_000_017, 1800],
    [1_000_017, 5400],
    [1_000_017, 90_000],
    [999_999, 61],
  ] as const) {
    const deadline = bucketDeadline(start, lifetime);
    const bucket = BigInt(deadlineBucketSeconds(lifetime));
    expect(deadline % bucket).toBe(0n);
    // At least half the lifetime, at most one grid step past it.
    expect(deadline - BigInt(start)).toBeGreaterThanOrEqual(
      BigInt(lifetime) / 2n,
    );
    expect(deadline - BigInt(start)).toBeLessThan(BigInt(lifetime) + bucket);
  }
  // Rounded down when that leaves enough: never later than the person allowed.
  expect(bucketDeadline(1_000_017, 1800)).toBe(1_001_700n);
  // A one-minute lifetime that rounding down would cut short is rounded up instead.
  expect(bucketDeadline(1_000_017, 60)).toBe(1_000_080n);
});
