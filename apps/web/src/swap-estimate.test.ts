import { expect, it, vi, beforeEach } from "vitest";
import preview from "../public/preview-config.json";
import type { Config } from "./types";
const mocks = vi.hoisted(() => ({ quote: vi.fn(), sandbox: vi.fn() }));
vi.mock("./quote", () => ({
  quoteUniswapV3: mocks.quote,
  sharedSwapQuoteSession: (rpc: unknown) => rpc,
  sealSwapPaths: () => [
    { pools: [{ pool: "first" }], path: "0x01" },
    { pools: [{ pool: "second" }], path: "0x02" },
  ],
}));
vi.mock("./preview/swap-quote", () => ({ quoteSandboxSwap: mocks.sandbox }));
import { readSwapEstimate } from "./swap-estimate";
const config = {
  ...preview,
  preview: false,
  swap: preview.marketSwap,
} as unknown as Config;
const now = () => Math.floor(Date.now() / 1000);
beforeEach(() => vi.resetAllMocks());
it("selects the best successful fresh route without requiring private notes", async () => {
  mocks.quote
    .mockResolvedValueOnce({ assetsOut: 90n, block: { timestamp: now() } })
    .mockResolvedValueOnce({ assetsOut: 100n, block: { timestamp: now() } });
  expect(
    await readSwapEstimate(
      config,
      "USDC",
      "WETH",
      100n,
      new AbortController().signal,
    ),
  ).toEqual({ assetsOut: 100n, simulated: false });
  expect(mocks.sandbox).not.toHaveBeenCalled();
});
it("never substitutes demo output for unavailable or stale live quotes", async () => {
  mocks.quote
    .mockRejectedValueOnce(new Error("RPC unavailable"))
    .mockResolvedValueOnce({
      assetsOut: 100n,
      block: { timestamp: now() - 300 },
    });
  await expect(
    readSwapEstimate(
      config,
      "USDC",
      "WETH",
      100n,
      new AbortController().signal,
    ),
  ).rejects.toThrow("Quote unavailable");
  expect(mocks.sandbox).not.toHaveBeenCalled();
});
it("rejects results from an estimate cancelled while the request was pending", async () => {
  const controller = new AbortController();
  mocks.quote.mockImplementation(async () => {
    controller.abort();
    return { assetsOut: 100n, block: { timestamp: now() } };
  });
  await expect(
    readSwapEstimate(config, "USDC", "WETH", 100n, controller.signal),
  ).rejects.toThrow();
});
it("identifies sandbox fallback output as simulated", async () => {
  mocks.sandbox.mockResolvedValue({ assetsOut: 99n, source: "demo-estimate" });
  expect(
    await readSwapEstimate(
      preview as unknown as Config,
      "USDC",
      "WETH",
      100n,
      new AbortController().signal,
    ),
  ).toEqual({ assetsOut: 99n, simulated: true });
  expect(mocks.quote).not.toHaveBeenCalled();
});
