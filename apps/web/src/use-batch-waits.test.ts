import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RelayStatus } from "@seal-pool/sdk/stark";
import { followBatchSlot } from "./use-batch-waits";

/**
 * A wallet whose `followBatch` reads the relayer's answers in turn every second and reports each
 * new state once, as the SDK's does, until one is final. Counts its follows.
 */
function relayerSaying(states: RelayStatus["state"][]) {
  let read = 0;
  const follows = { count: 0 };
  const wallet = {
    async followBatch(
      _id: string,
      _relay: unknown,
      options: {
        signal?: AbortSignal;
        onStatus?: (status: RelayStatus) => void;
      } = {},
    ): Promise<RelayStatus> {
      follows.count++;
      let last: string | undefined;
      for (;;) {
        options.signal?.throwIfAborted();
        const state = states[Math.min(read++, states.length - 1)];
        if (state !== last) {
          last = state;
          options.onStatus?.({ state });
        }
        if (["settled", "skipped", "released", "expired"].includes(state))
          return { state };
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    },
  };
  return { wallet, follows };
}

const relay = { followBatch: () => Promise.resolve({ state: "queued" }) };

describe("following a batch slot", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("says Not found of a slot the relayer forgot, once this device queued it, though it said unknown before it was listed", async () => {
    // Before the relayer admits it, it doesn't know the slot; it queues it, and its one listing
    // is read elsewhere (the receipt's status), then it knows the slot no more.
    const { wallet, follows } = relayerSaying(["unknown"]);
    let queued = false;
    const seen: string[] = [];
    const controller = new AbortController();
    const followed = followBatchSlot(wallet, "slot", relay, {
      signal: controller.signal,
      queued: () => queued,
      onStatus: (status) => seen.push(status.state),
      refollowMs: 5000,
    });
    await vi.advanceTimersByTimeAsync(3000);
    expect(seen).toEqual([]);
    // The relayer queued it: this device saved its label.
    queued = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(seen).toEqual(["unknown"]);
    expect(follows.count).toBe(2);
    const stopped = expect(followed).rejects.toThrow("closed");
    controller.abort(new Error("closed"));
    await vi.advanceTimersByTimeAsync(1000);
    await stopped;
  });

  it("says unknown of a slot it listed, and follows a listed one to its end", async () => {
    const { wallet, follows } = relayerSaying([
      "unknown",
      "queued",
      "unknown",
      "queued",
      "settled",
    ]);
    const seen: string[] = [];
    const followed = followBatchSlot(wallet, "slot", relay, {
      signal: new AbortController().signal,
      queued: () => false,
      onStatus: (status) => seen.push(status.state),
      refollowMs: 5000,
    });
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(followed).resolves.toEqual({ state: "settled" });
    // The first `unknown` came before it was listed: it isn't shown.
    expect(seen).toEqual(["queued", "unknown", "queued", "settled"]);
    expect(follows.count).toBe(2);
  });

  it("stops when it is aborted while it waits to follow again", async () => {
    const { wallet, follows } = relayerSaying(["unknown"]);
    const controller = new AbortController();
    const followed = followBatchSlot(wallet, "slot", relay, {
      signal: controller.signal,
      queued: () => false,
      onStatus: () => undefined,
      refollowMs: 5000,
    });
    const settled = expect(followed).rejects.toThrow("closed");
    await vi.advanceTimersByTimeAsync(2000);
    controller.abort(new Error("closed"));
    await settled;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(follows.count).toBe(1);
  });
});
