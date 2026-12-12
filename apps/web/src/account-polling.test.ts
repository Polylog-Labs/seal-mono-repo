import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  canSkipAccountSync,
  IDLE_ACCOUNT_POLL_MS,
  pollAccount,
} from "./account-polling";
import { poolTip } from "./relayer-availability";
import type { SealAccountWallet } from "./seal-account";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

function idleWallet() {
  const timestamp = Math.floor(Date.now() / 1000);
  const tip = { block: 103, timestamp, leaves: 2 };
  const nextIndex = vi.fn(async () => 2n);
  const wallet = {
    pool: { nextIndex },
    sdk: { state: { inFlight: [], intents: [], legs: [] } },
    view: { time: timestamp - 36, head: { number: 100 }, leaves: ["a", "b"] },
  } as unknown as SealAccountWallet;
  return { wallet, tip, nextIndex, syncedAt: Date.now() - 15_000 };
}

it("uses only a newer relayer count for an idle check and never renews a full sync", async () => {
  const { wallet, nextIndex, tip, syncedAt } = idleWallet();
  expect(await canSkipAccountSync(wallet, syncedAt, poolTip(tip))).toBe(true);
  for (const leaves of [0, 3]) {
    expect(await canSkipAccountSync(wallet, syncedAt, { ...tip, leaves })).toBe(
      false,
    );
  }
  expect(await canSkipAccountSync(wallet, 0, tip)).toBe(false);
  expect(await canSkipAccountSync(wallet, Date.now() - 60_000, tip)).toBe(
    false,
  );
  expect(nextIndex).not.toHaveBeenCalled();
});

it("falls back to the pool counter for absent, stale or invalid hints and syncs on errors", async () => {
  const { wallet, nextIndex, tip, syncedAt } = idleWallet();
  for (const value of [
    undefined,
    { ...tip, leaves: "2" },
    { ...tip, leaves: -1 },
    { ...tip, leaves: 2 ** 32 },
    { ...tip, block: 100 },
    { ...tip, timestamp: tip.timestamp - 30 },
    { ...tip, timestamp: tip.timestamp + 30 },
  ]) {
    nextIndex.mockResolvedValueOnce(5n);
    expect(await canSkipAccountSync(wallet, syncedAt, poolTip(value))).toBe(
      false,
    );
  }
  expect(await canSkipAccountSync(wallet, syncedAt)).toBe(true);
  nextIndex.mockRejectedValueOnce(new Error("offline"));
  expect(await canSkipAccountSync(wallet, syncedAt)).toBe(false);
});

it.each([
  { inFlight: [{ state: "submitted" }] },
  { intents: [{ expiresAt: 1e12 }] },
  { legs: [{ deadline: 1e12 }] },
])("continues syncing time-sensitive wallet state %j", async (state) => {
  const { wallet, tip, syncedAt, nextIndex } = idleWallet();
  Object.assign(wallet.sdk.state, state);
  expect(await canSkipAccountSync(wallet, syncedAt, tip)).toBe(false);
  expect(nextIndex).not.toHaveBeenCalled();
});

it("checks on account open, then waits five minutes between scans", async () => {
  const refresh = vi.fn(async () => {});
  const polling = pollAccount(refresh, () => IDLE_ACCOUNT_POLL_MS);
  await vi.advanceTimersByTimeAsync(299999);
  expect(refresh).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(refresh).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(300000);
  expect(refresh).toHaveBeenCalledTimes(3);
  polling.stop();
});

it("does not stack slow scans or focus events, and waits after a slow scan completes", async () => {
  let finish!: () => void;
  const refresh = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const polling = pollAccount(refresh, () => IDLE_ACCOUNT_POLL_MS);
  await vi.advanceTimersByTimeAsync(60000);
  await Promise.all([polling.check(), polling.check()]);
  expect(refresh).toHaveBeenCalledTimes(1);
  finish();
  await vi.advanceTimersByTimeAsync(299999);
  expect(refresh).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(refresh).toHaveBeenCalledTimes(2);
  polling.stop();
  finish();
  await vi.advanceTimersByTimeAsync(60000);
  expect(refresh).toHaveBeenCalledTimes(2);
});

it("retries a failed read and resets the scheduled timer after a connection event", async () => {
  const refresh = vi
    .fn()
    .mockRejectedValueOnce(new Error("Offline"))
    .mockResolvedValue(undefined);
  const polling = pollAccount(refresh, () => IDLE_ACCOUNT_POLL_MS);
  await vi.advanceTimersByTimeAsync(300000);
  expect(refresh).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1000);
  await polling.check();
  expect(refresh).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(299999);
  expect(refresh).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1);
  expect(refresh).toHaveBeenCalledTimes(4);
  polling.stop();
});

it("focus and connection events only scan when due and coalesce after sleep", async () => {
  const refresh = vi.fn(async () => {});
  const polling = pollAccount(refresh, () => IDLE_ACCOUNT_POLL_MS);
  await vi.advanceTimersByTimeAsync(1000);
  await Promise.all([polling.checkIfDue(), polling.checkIfDue()]);
  expect(refresh).toHaveBeenCalledTimes(1);
  // Advancing wall time simulates a suspended background tab without firing timers.
  vi.setSystemTime(Date.now() + 300000);
  await Promise.all([polling.checkIfDue(), polling.checkIfDue()]);
  expect(refresh).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(299999);
  expect(refresh).toHaveBeenCalledTimes(2);
  polling.stop();
  await vi.advanceTimersByTimeAsync(300001);
  await polling.checkIfDue();
  expect(refresh).toHaveBeenCalledTimes(2);
});

it("retries transient failures promptly with bounded backoff and resets after success", async () => {
  const refresh = vi.fn().mockRejectedValue(new Error("Offline"));
  const polling = pollAccount(refresh, () => IDLE_ACCOUNT_POLL_MS);
  await vi.advanceTimersByTimeAsync(4999);
  expect(refresh).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(refresh).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(10000);
  expect(refresh).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(20000);
  expect(refresh).toHaveBeenCalledTimes(4);
  await vi.advanceTimersByTimeAsync(60000);
  expect(refresh).toHaveBeenCalledTimes(4);
  refresh.mockResolvedValue(undefined);
  await polling.checkIfDue();
  expect(refresh).toHaveBeenCalledTimes(5);
  await polling.checkIfDue();
  expect(refresh).toHaveBeenCalledTimes(5);
  polling.stop();
});
