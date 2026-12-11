import { expect, it, vi } from "vitest";
import { isRpcLogHeadLag, retryRpcLogHeadLag } from "../src/rpcLogRetry.js";

const lag = {
  code: -32000,
  message:
    "block range extends beyond current head block: requested 11883706, head 11883705",
};

it("recognizes only a log-head race, excluding reverts, writes and invalid filters", () => {
  expect(isRpcLogHeadLag("eth_getLogs", lag)).toBe(true);
  for (const error of [
    undefined,
    { ...lag, code: 3 },
    { ...lag, data: "0xdead" },
    { ...lag, message: "invalid block range" },
    { code: -32602, message: "Invalid filter" },
    { ...lag, message: "execution reverted: " + lag.message },
  ])
    expect(isRpcLogHeadLag("eth_getLogs", error)).toBe(false);
  for (const method of [
    "eth_call",
    "eth_estimateGas",
    "eth_sendTransaction",
    "eth_sendRawTransaction",
  ])
    expect(isRpcLogHeadLag(method, lag)).toBe(false);
});

it("bounds retries, waits for propagation, and leaves the final error intact", async () => {
  vi.useFakeTimers();
  try {
    const read = vi.fn().mockRejectedValue(lag);
    const result = retryRpcLogHeadLag("eth_getLogs", read);
    const failed = expect(result).rejects.toBe(lag);
    await vi.advanceTimersByTimeAsync(249);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(750);
    await failed;
    expect(read).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("does not retry unrelated failures or transaction submission", async () => {
  for (const [method, error] of [
    ["eth_getLogs", new Error("offline")],
    ["eth_getLogs", { code: -32602, message: "Invalid filter" }],
    ["eth_sendRawTransaction", lag],
  ] as const) {
    const read = vi.fn().mockRejectedValue(error);
    await expect(retryRpcLogHeadLag(method, read)).rejects.toBe(error);
    expect(read).toHaveBeenCalledTimes(1);
  }
});

it("recognizes the race inside a provider's wrapped error", () => {
  expect(
    isRpcLogHeadLag("eth_getLogs", { code: "UNKNOWN_ERROR", error: lag }),
  ).toBe(true);
  expect(isRpcLogHeadLag("eth_getLogs", { info: { error: lag } })).toBe(true);
  expect(isRpcLogHeadLag("eth_getLogs", { error: { ...lag, code: 3 } })).toBe(
    false,
  );
  expect(isRpcLogHeadLag("eth_call", { error: lag })).toBe(false);
});
