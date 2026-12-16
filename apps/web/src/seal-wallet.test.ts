import { afterEach, expect, it, vi } from "vitest";
import deployment from "../test-support/fork-deployment";
import { memoStoreFor } from "./seal-wallet";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("a stalled relayer read releases the account and the next refresh can reconnect", async () => {
  const config = { ...deployment, relayerUrl: "https://retry.example.test" };
  const deadlines: AbortController[] = [];
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    expect(ms).toBe(6000);
    const controller = new AbortController();
    deadlines.push(controller);
    return controller.signal;
  });
  let ready = false;
  vi.stubGlobal("fetch", (input: string, init: RequestInit) => {
    if (ready && input.endsWith("/relay/info"))
      return Promise.resolve(
        Response.json({
          stack: "hash-based",
          chainId: String(config.chainId),
          pool: config.sealPool.pool,
        }),
      );
    return new Promise((_resolve, reject) => {
      init.signal!.addEventListener(
        "abort",
        () => reject(init.signal!.reason),
        { once: true },
      );
    });
  });
  const pending = memoStoreFor(config);
  expect(memoStoreFor(config)).toBe(pending);
  deadlines[0].abort();
  await expect(pending).resolves.toBeUndefined();
  ready = true;
  const store = await memoStoreFor(config);
  expect(store).toBeDefined();
  const read = store!.get("0x" + "11".repeat(32));
  expect(deadlines).toHaveLength(3);
  deadlines[2].abort();
  await expect(read).rejects.toMatchObject({ name: "AbortError" });
});

it("a long relayer throttle cannot block the balance until the next minute", async () => {
  const config = {
    ...deployment,
    relayerUrl: "https://throttled.example.test",
  };
  const request = vi.fn(
    async () =>
      new Response(null, {
        status: 429,
        headers: { "Retry-After": "60" },
      }),
  );
  vi.stubGlobal("fetch", request);
  await expect(memoStoreFor(config)).resolves.toBeUndefined();
  expect(request).toHaveBeenCalledTimes(1);
});
