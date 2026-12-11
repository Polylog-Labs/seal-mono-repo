import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDLE_ACCOUNT_POLL_MS, pollAccount } from "./account-polling";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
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
