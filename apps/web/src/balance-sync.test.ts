import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { syncBalances } from "./balance-sync";
import { errorText, OfflineError, RpcsUnavailableError } from "./errors";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const sync = (
  read: () => Promise<void>,
  options: Partial<Parameters<typeof syncBalances>[1]> = {},
) =>
  syncBalances(read, {
    current: () => true,
    catchingUp: () => {},
    internet: async () => true,
    fallbacks: true,
    ...options,
  });
/** The error a sync ends with, once its waits have passed. */
async function failureOf(work: Promise<void>) {
  const failure = work.then(
    () => undefined,
    (error) => error,
  );
  await vi.runAllTimersAsync();
  return failure;
}

const pruned = Object.assign(new Error("pruned history unavailable"), {
  code: 4444,
});
const outages: unknown[] = [
  new TypeError("Load failed"),
  { cause: new TypeError("Failed to fetch") },
  new Error("gateway", { cause: new Error("RPC read timed out") }),
  { status: 429 },
  { status: 503 },
  pruned,
  Object.assign(new Error("invalid params"), { code: -32602 }),
  new Error("No configured RPC passed chain, freshness and continuity checks"),
];

describe.each(outages)("when every RPC failed (%j)", (failure) => {
  it("tries the whole list a second time", async () => {
    const read = vi
      .fn()
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce(undefined);
    expect(await failureOf(sync(read))).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("says the RPCs are unavailable after the second failure", async () => {
    const read = vi.fn().mockRejectedValue(failure);
    const error = await failureOf(sync(read));
    expect(error).toBeInstanceOf(RpcsUnavailableError);
    expect(errorText(error)).toMatch(/RPCs are currently unavailable/);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("says there is no internet instead of blaming the RPCs", async () => {
    const read = vi.fn().mockRejectedValue(failure);
    const error = await failureOf(sync(read, { internet: async () => false }));
    expect(error).toBeInstanceOf(OfflineError);
    expect(errorText(error)).toMatch(/You’re offline/);
    expect(read).toHaveBeenCalledTimes(1);
  });
});

it("names the remedy when the person's only RPC has no history", async () => {
  const read = vi.fn().mockRejectedValue(pruned);
  expect(await failureOf(sync(read, { fallbacks: false }))).toBe(pruned);
  expect(errorText(pruned)).toMatch(/Settings → RPC connection/);
});

it("stops if the review closes, the account locks or the network switches", async () => {
  let live = true;
  const failure = new Error("Network request failed");
  const read = vi.fn().mockRejectedValue(failure);
  const work = failureOf(
    sync(read, {
      current: () => live,
      internet: async () => {
        live = false;
        return true;
      },
    }),
  );
  expect(await work).toBe(failure);
  expect(read).toHaveBeenCalledTimes(1);
});

it.each([
  "Execution reverted",
  "Conflicting finalized history",
  "Not a valid commitment",
])("does not retry %s", async (message) => {
  const failure = new Error(message);
  const read = vi.fn().mockRejectedValue(failure);
  expect(await failureOf(sync(read))).toBe(failure);
  expect(read).toHaveBeenCalledTimes(1);
});

it("waits briefly for an RPC whose head is behind", async () => {
  const read = vi
    .fn()
    .mockRejectedValue(
      new Error("block range extends beyond current head block"),
    );
  const catchingUp = vi.fn();
  expect(await failureOf(sync(read, { catchingUp }))).toBeInstanceOf(
    RpcsUnavailableError,
  );
  expect(read).toHaveBeenCalledTimes(3);
  expect(catchingUp).toHaveBeenCalledTimes(2);
});
