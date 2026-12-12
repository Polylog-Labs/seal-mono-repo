import { describe, expect, it, vi } from "vitest";
import { reloadOnStaleRelease } from "./stale-release";
import { proofEnded, proofStarted } from "./proof-activity";

function setup() {
  const listeners: ((event: Event) => void)[] = [];
  const reload = vi.fn();
  const target = {
    addEventListener: (type: string, listener: (event: Event) => void) => {
      if (type === "vite:preloadError") listeners.push(listener);
    },
    location: { reload },
  } as unknown as Parameters<typeof reloadOnStaleRelease>[0];
  const saved = new Map<string, string>();
  const storage = {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => void saved.set(key, value),
  };
  let time = 1_000_000;
  const beforeReload = vi.fn(async () => {
    // The reload waits for the unlock to be dropped everywhere.
    expect(reload).not.toHaveBeenCalled();
  });
  reloadOnStaleRelease(target, storage, () => time, beforeReload);
  const fail = () => {
    const event = new Event("vite:preloadError", { cancelable: true });
    for (const listener of listeners) listener(event);
    return event;
  };
  return { reload, beforeReload, fail, later: (ms: number) => (time += ms) };
}

describe("a tab left open across a deploy", () => {
  it("keeps the account open during a proof and can still reload on the next failure", async () => {
    const { reload, beforeReload, fail } = setup();
    proofStarted();
    try {
      fail();
      expect(beforeReload).not.toHaveBeenCalled();
      expect(reload).not.toHaveBeenCalled();
    } finally {
      proofEnded();
    }
    fail();
    expect(beforeReload).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  it("drops the open account everywhere, then reloads once when a code file the old release named is gone", async () => {
    const { reload, beforeReload, fail } = setup();
    const event = fail();
    expect(event.defaultPrevented).toBe(true);
    expect(beforeReload).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  it("still reloads when dropping the handover fails", async () => {
    const { reload, beforeReload, fail } = setup();
    beforeReload.mockRejectedValueOnce(new Error("no worker"));
    fail();
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  it("never loops: a second failure within a minute leaves the error standing", async () => {
    const { reload, fail, later } = setup();
    fail();
    later(10_000);
    const event = fail();
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(event.defaultPrevented).toBe(false);
    later(60_000);
    fail();
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(2));
  });
});
