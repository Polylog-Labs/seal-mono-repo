import { afterEach, beforeEach, it, expect, vi } from "vitest";
import { syncBalances } from "./balance-sync";
import { balanceConnectionFailed } from "./errors";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it("distinguishes a broken connection from a response from the RPC", () => {
  expect(balanceConnectionFailed(new TypeError("Load failed"))).toBe(true);
  expect(
    balanceConnectionFailed({ cause: new TypeError("Failed to fetch") }),
  ).toBe(true);
  expect(balanceConnectionFailed({ status: 429 })).toBe(false);
  expect(balanceConnectionFailed({ status: 503 })).toBe(false);
  expect(balanceConnectionFailed(new Error("pruned history unavailable"))).toBe(
    false,
  );
});

it.each([
  new TypeError("Load failed"),
  new Error("gateway", { cause: new Error("RPC read timed out") }),
  { status: 503 },
])("recovers from a short read interruption", async (failure) => {
  const read = vi
    .fn()
    .mockRejectedValueOnce(failure)
    .mockResolvedValueOnce(undefined);
  const work = syncBalances(read, () => true, vi.fn());
  await vi.advanceTimersByTimeAsync(350);
  await work;
  expect(read).toHaveBeenCalledTimes(2);
});

it("stops if the review closes, the account locks or the network switches", async () => {
  let live = true;
  const read = vi.fn().mockRejectedValue(new Error("Network request failed"));
  const work = expect(
    syncBalances(read, () => live, vi.fn()),
  ).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(200);
  live = false;
  await vi.runAllTimersAsync();
  await work;
  expect(read).toHaveBeenCalledTimes(1);
});

it("retries a persistent outage once and skips the retry if failover took too long", async () => {
  for (const delay of [1, 8000]) {
    const read = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, delay));
      throw new Error("RPC read timed out");
    });
    const work = expect(
      syncBalances(read, () => true, vi.fn()),
    ).rejects.toThrow();
    await vi.runAllTimersAsync();
    await work;
    expect(read).toHaveBeenCalledTimes(delay === 1 ? 2 : 1);
  }
});
it.each([
  "Execution reverted",
  "Conflicting finalized history",
  "pruned history unavailable",
  "Not a valid commitment",
])("does not retry %s", async (message) => {
  const read = vi.fn().mockRejectedValue(new Error(message));
  await expect(syncBalances(read, () => true, vi.fn())).rejects.toThrow(
    message,
  );
  expect(read).toHaveBeenCalledTimes(1);
});
it("keeps the existing short Sepolia head-lag recovery", async () => {
  const read = vi
    .fn()
    .mockRejectedValue(
      new Error("block range extends beyond current head block"),
    );
  const waiting = vi.fn();
  const work = expect(syncBalances(read, () => true, waiting)).rejects.toThrow(
    "RPC is catching up",
  );
  await vi.runAllTimersAsync();
  await work;
  expect(read).toHaveBeenCalledTimes(3);
  expect(waiting).toHaveBeenCalledTimes(2);
});
