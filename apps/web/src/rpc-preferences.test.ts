import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Config } from "./types";
import {
  normalizeRpcUrl,
  rpcPreferenceKey,
  savedRpcUrl,
  saveRpcUrl,
  withCustomRpc,
} from "./rpc-preferences";
import { testRpcConnection } from "./rpc-diagnostics";

const config = {
  chainId: 11155111,
  chainName: "Sepolia",
  local: false,
  deploymentId: "pool-a",
  rpcUrl: "https://default.example/",
  rpcFallbacks: ["https://fallback.example/"],
  pool: `0x${"11".repeat(20)}`,
  rpcPolicy: {
    checkpoint: { number: 42, hash: `0x${"42".repeat(32)}` },
    maxHeadAgeSeconds: 120,
    maxHeadLagBlocks: 12,
    requestTimeoutMs: 2000,
  },
} as Config;
let storage: Map<string, string>;
beforeEach(() => {
  storage = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
});
afterEach(() => vi.unstubAllGlobals());
it("applies a network-local preference before any provider is made, with no default fallback", () => {
  saveRpcUrl(config, "https://private.example/rpc?key=secret");
  const custom = withCustomRpc(config);
  expect(custom.rpcUrl).toContain("private.example");
  expect(custom.rpcFallbacks).toEqual([]);
  expect(custom.rpcPolicy).toBe(config.rpcPolicy);
  expect(custom.walletRpcUrl).toBe(custom.rpcUrl);
  expect(savedRpcUrl({ ...config, deploymentId: "pool-b" })).toBe(
    custom.rpcUrl,
  );
  expect(savedRpcUrl({ ...config, chainId: 8453 })).toBeUndefined();
  expect(savedRpcUrl({ ...config, local: true })).toBeUndefined();
  expect(withCustomRpc({ ...config, preview: true }).rpcUrl).toBe(
    config.rpcUrl,
  );
  saveRpcUrl(config);
  expect(withCustomRpc(config)).toBe(config);
});
it("keeps corrupt stored endpoints from causing a public fallback", () => {
  storage.set(rpcPreferenceKey(config), "javascript:secret");
  expect(withCustomRpc(config).rpcUrl).toBe("https://invalid.invalid/");
  expect(withCustomRpc(config).rpcFallbacks).toEqual([]);
});
it.each([
  "http://rpc.example",
  "http://localhost.example",
  "https://user:secret@rpc.example",
  "https://rpc.example/#secret",
  "file:///rpc",
  "wss://rpc.example",
  "https://rpc.example/" + "a".repeat(2050),
])("rejects unsafe endpoint %s", (endpoint) => {
  expect(() => normalizeRpcUrl(endpoint, config)).toThrow();
});
it("supports explicit loopback testing but preserves local deployment restrictions", () => {
  expect(normalizeRpcUrl(" http://127.0.0.1:8545 ", config)).toBe(
    "http://127.0.0.1:8545/",
  );
  expect(normalizeRpcUrl("http://localhost:8545", config)).toBe(
    "http://localhost:8545/",
  );
  expect(() =>
    normalizeRpcUrl("https://rpc.example", { ...config, local: true }),
  ).toThrow();
});

function fixture(overrides: Record<string, unknown> = {}) {
  return vi.fn(async (_url, options) => {
    const body = JSON.parse(options!.body as string);
    let result: unknown;
    switch (body.method) {
      case "eth_chainId":
        result = "0xaa36a7";
        break;
      case "eth_getBlockByNumber":
        result = {
          number: body.params[0] === "latest" ? "0x100" : "0x2a",
          timestamp: `0x${Math.floor(Date.now() / 1000).toString(16)}`,
          hash: config.rpcPolicy!.checkpoint.hash,
        };
        break;
      case "eth_getCode":
        result = "0x6000";
        break;
      case "eth_getLogs":
        result = [];
        break;
    }
    return Response.json({
      jsonrpc: "2.0",
      id: body.id,
      result: body.method in overrides ? overrides[body.method] : result,
    });
  }) as ReturnType<typeof vi.fn<typeof fetch>>;
}
it("tests the selected endpoint directly, verifies chain history and contract presence, and excludes credentials", async () => {
  const request = fixture();
  const result = await testRpcConnection(
    config,
    "https://private.example/?key=secret",
    new AbortController().signal,
    request,
  );
  expect(result.block).toBe(256);
  expect(result.latencyMs).toBeGreaterThanOrEqual(0);
  expect(request).toHaveBeenCalledTimes(5);
  for (const [url, options] of request.mock.calls) {
    expect(url).toBe("https://private.example/?key=secret");
    expect(options).toMatchObject({
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "error",
    });
  }
});
it("rejects a different chain before sending any account/deployment information", async () => {
  const request = fixture({ eth_chainId: "0x1" });
  await expect(
    testRpcConnection(
      config,
      "https://rpc.example",
      new AbortController().signal,
      request,
    ),
  ).rejects.toThrow("Wrong network");
  expect(request).toHaveBeenCalledTimes(1);
});
it("rejects stale, divergent, missing-contract and broken history responses", async () => {
  for (const [override, error] of [
    [
      {
        eth_getBlockByNumber: {
          number: "0x100",
          timestamp: "0x1",
          hash: config.rpcPolicy!.checkpoint.hash,
        },
      },
      "behind",
    ],
    [
      {
        eth_getBlockByNumber: {
          number: "0x100",
          timestamp: `0x${Math.floor(Date.now() / 1000).toString(16)}`,
          hash: `0x${"ff".repeat(32)}`,
        },
      },
      "pinned chain",
    ],
    [{ eth_getCode: "0x" }, "SEAL is missing on this RPC"],
    [{ eth_getLogs: null }, "invalid event"],
  ] as const) {
    await expect(
      testRpcConnection(
        config,
        "https://rpc.example",
        new AbortController().signal,
        fixture(override),
      ),
    ).rejects.toThrow(error);
  }
});
it("does not expose endpoint keys in network or RPC errors", async () => {
  for (const request of [
    vi.fn().mockRejectedValue(new Error("https://rpc.example/?secret=key")),
    vi
      .fn()
      .mockResolvedValue(Response.json({ error: { message: "secret=key" } })),
  ]) {
    await expect(
      testRpcConnection(
        config,
        "https://rpc.example/?secret=key",
        new AbortController().signal,
        request,
      ),
    ).rejects.not.toThrow("secret");
  }
});
