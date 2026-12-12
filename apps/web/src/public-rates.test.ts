import { readPublicMarket } from "./market/read-public-market";
import { afterEach, expect, it, vi } from "vitest";
import preview from "../public/preview-config.json";
import { loadConfig, validateConfig } from "./config";
import { readPublicRates } from "./public-rates";
const config = validateConfig({
  ...preview,
  marketSwap: undefined,
  tokens: preview.tokens.slice(0, 2),
});
afterEach(() => vi.unstubAllGlobals());
function mockRpc(reserve: (data: string) => string, chain = "0x1") {
  const calls: { method: string; params: unknown[] }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      const result =
        body.method === "eth_chainId"
          ? chain
          : body.method === "eth_blockNumber"
            ? "0x123"
            : reserve(body.params[0].data);
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result }),
      );
    }),
  );
  return calls;
}
const reserve = (ray: bigint, borrowRay = 0n, configuration = 0n) =>
  "0x" +
  configuration.toString(16).padStart(64, "0") +
  "0".repeat(64) +
  ray.toString(16).padStart(64, "0") +
  "0".repeat(64) +
  borrowRay.toString(16).padStart(64, "0");
it("reads supply and variable borrow rates at one block without any wallet calls", async () => {
  const calls = mockRpc(() => reserve(5n * 10n ** 25n, 8n * 10n ** 25n));
  const rates = await readPublicRates(config, new AbortController().signal);
  expect(rates.map((rate) => rate.apr)).toEqual([0.05, 0.05]);
  expect(rates.map((rate) => rate.borrowApr)).toEqual([0.08, 0.08]);
  expect(calls.map((call) => call.method)).toEqual([
    "eth_chainId",
    "eth_blockNumber",
    "eth_call",
    "eth_call",
  ]);
  for (const call of calls.slice(2)) expect(call.params[1]).toBe("0x123");
  expect((calls[2].params[0] as { data: string }).data).toBe(
    "0x35ea6a75" +
      config.tokens[0].address.slice(2).toLowerCase().padStart(64, "0"),
  );
});
it("decodes Aave reserve liquidation threshold and penalty", async () => {
  const configuration = 8050n | (8300n << 16n) | (10500n << 32n);
  mockRpc(() => reserve(5n * 10n ** 25n, 8n * 10n ** 25n, configuration));
  const rates = await readPublicRates(config, new AbortController().signal);
  expect(rates[0].liquidationThreshold).toBe(0.83);
  expect(rates[0].ltv).toBe(0.805);
  expect(rates[0].liquidationPenalty).toBeCloseTo(0.05);
});
it("keeps USDC available if only the USDT reserve fails", async () => {
  mockRpc((data) =>
    data.endsWith(config.tokens[0].address.slice(2).toLowerCase())
      ? reserve(3n * 10n ** 25n)
      : "0x",
  );
  const rates = await readPublicRates(config, new AbortController().signal);
  expect(rates.map((rate) => rate.symbol)).toEqual(["USDC"]);
});
it("rejects a wrong chain and malformed or oversized reserve data", async () => {
  mockRpc(() => reserve(0n), "0x2105");
  await expect(
    readPublicRates(config, new AbortController().signal),
  ).rejects.toThrow(/network/);
  for (const result of [
    "0x1",
    reserve(1n << 128n),
    reserve(0n, 1n << 128n),
    "0x" + "0".repeat(3 * 64),
  ]) {
    mockRpc(() => result);
    expect(await readPublicRates(config, new AbortController().signal)).toEqual(
      [],
    );
  }
});
it("accepts a genuine zero rate and propagates aborts", async () => {
  mockRpc(() => reserve(0n));
  expect(
    (await readPublicRates(config, new AbortController().signal))[0].apr,
  ).toBe(0);
  expect(
    (await readPublicRates(config, new AbortController().signal))[0].borrowApr,
  ).toBe(0);
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.reject(new DOMException("Aborted", "AbortError"))),
  );
  await expect(
    readPublicRates(config, new AbortController().signal),
  ).rejects.toThrow(/Aborted/);
});
it("fails closed on invalid deployment and local/preview configurations", () => {
  expect(validateConfig(preview)).toEqual(preview);
  for (const invalid of [
    { ...preview, local: true },
    { ...preview, preview: "true" },
    { ...preview, chainId: 0 },
    { ...preview, rpcUrl: "javascript:alert(1)" },
    { ...preview, tokens: [preview.tokens[0], preview.tokens[0]] },
  ])
    expect(() => validateConfig(invalid)).toThrow();
});
it("uses the demo when a fresh Vite checkout has no local deployment file", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(
      new Response("<html>Vite fallback</html>", {
        headers: { "content-type": "text/html" },
      }),
    )
    .mockResolvedValueOnce(new Response(JSON.stringify(preview)));
  vi.stubGlobal("fetch", request);
  expect(await loadConfig(new AbortController().signal)).toEqual(preview);
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[1][0]).toBe("/preview-config.json");
});

it("includes wstETH in Aave lending rates", async () => {
  const calls = mockRpc(() => reserve(5n * 10n ** 25n));
  const rates = await readPublicRates(
    validateConfig(preview),
    new AbortController().signal,
  );
  expect(rates.find((rate) => rate.symbol === "wstETH")?.apr).toBeCloseTo(0.05);
  expect(calls.filter((call) => call.method === "eth_call")).toHaveLength(
    preview.tokens.filter((t) => t.mode !== "idle").length,
  );
});

it.each([
  ["app.seal.eth.limo", null],
  ["app.sealpool.app", "https://custom-rpc.example/"],
])("reads rates on %s without the hosted cache", async (hostname, custom) => {
  vi.stubGlobal("location", { hostname });
  vi.stubGlobal("localStorage", { getItem: () => custom });
  const urls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url, options) => {
      urls.push(url);
      if (url === "/preview-config.json") return Response.json(preview);
      const rpc = JSON.parse(options.body);
      const result =
        rpc.method === "eth_chainId"
          ? "0x1"
          : rpc.method === "eth_blockNumber"
            ? "0x123"
            : reserve(5n * 10n ** 25n);
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
    }),
  );
  const { rates } = await readPublicMarket(
    "rates",
    1,
    new AbortController().signal,
  );
  expect(rates?.find((r) => r.symbol === "USDC")?.apr).toBe(0.05);
  expect(new Set(urls)).toEqual(
    new Set(["/preview-config.json", custom ?? preview.rpcUrl]),
  );
});
