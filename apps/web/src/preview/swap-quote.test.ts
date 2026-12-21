import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  quoteUniswapV3,
  swapMinimumReceived,
  type V3Quote,
  type V3QuoteRequest,
} from "../quote";
import ethereum from "../../public/preview-config.json";
import base from "../../public/preview-base-config.json";
import type { Config } from "../types";
import { quoteSandboxSwap } from "./swap-quote";
import { demoPairs, demoUnit, withDemoEth } from "./markets";
import { applyDemoOperation, initialDemo } from "./demo";

vi.mock("../quote", async (original) => ({
  ...(await original<typeof import("../quote")>()),
  quoteUniswapV3: vi.fn(),
}));

const config = ethereum as Config;
const market = vi.mocked(quoteUniswapV3);
const quote = (signal = new AbortController().signal) =>
  quoteSandboxSwap(config, "USDC", "USDT", 100_000_000n, 73, signal);
function live(request: V3QuoteRequest): V3Quote {
  return {
    ...request,
    chainId: 1n,
    assetsOut: 100_000_000n,
    minAssetsOut: swapMinimumReceived(100_000_000n, request.slippageBps),
    priceImpactBps: 10n,
    dexGasEstimate: 100000n,
    block: {
      number: 1,
      hash: "0x" + "11".repeat(32),
      timestamp: Math.floor(Date.now() / 1000),
    },
    expiresAt: BigInt(Math.floor(Date.now() / 1000) + request.maxAgeSeconds),
  };
}
beforeEach(() => {
  vi.useFakeTimers();
  market.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("bounded sandbox quotes", () => {
  it("rejects amounts above the demo limit before contacting a market", async () => {
    for (const source of ["USDC", "WBTC", "WETH"] as const)
      await expect(
        quoteSandboxSwap(
          config,
          source,
          "USDT",
          1_000_000n * demoUnit(source) + 1n,
          50,
          new AbortController().signal,
        ),
      ).rejects.toThrow(/Invalid swap amount/);
    expect(market).not.toHaveBeenCalled();
  });

  it("uses live quotes when they finish, with no background timeout", async () => {
    market.mockImplementation(async (_, __, request) => live(request));
    const result = await quote();
    expect(result.source).toBe("market");
    expect(result.assetsOut).toBe(100_000_000n);
    expect(result.minAssetsOut).toBe(99_270_000n);
    // ethers v6 emits its initial network event on the next event-loop turn.
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("returns a labeled estimate at 8 seconds and stops accepting late replies", async () => {
    const pending: Array<{
      resolve: (quote: V3Quote) => void;
      request: V3QuoteRequest;
      signal?: AbortSignal;
    }> = [];
    market.mockImplementation(
      (_, __, request, signal) =>
        new Promise((resolve) => pending.push({ resolve, request, signal })),
    );
    let finished = false;
    const result = quote().then((value) => {
      finished = true;
      return value;
    });
    await vi.advanceTimersByTimeAsync(7999);
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const fallback = await result;
    expect(fallback.source).toBe("demo-estimate");
    expect(fallback).not.toHaveProperty("block");
    expect(fallback.assetsOut).toBe(99_490_050n);
    expect(fallback.minAssetsOut).toBe(98_763_772n);
    expect(pending.every((item) => item.signal?.aborted)).toBe(true);
    for (const item of pending) item.resolve(live(item.request));
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBe(fallback);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps a verified quote when an alternative route times out", async () => {
    market.mockImplementationOnce(async (_, __, request) => live(request));
    market.mockImplementation(() => new Promise(() => {}));
    const result = quote();
    await vi.advanceTimersByTimeAsync(8000);
    expect((await result).source).toBe("market");
  });

  it("does not turn cancellation into an estimate", async () => {
    market.mockImplementation(() => new Promise(() => {}));
    const controller = new AbortController();
    const result = expect(quote(controller.signal)).rejects.toThrow(
      "Changed asset",
    );
    controller.abort(new Error("Changed asset"));
    await result;
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    await expect(quote(controller.signal)).rejects.toThrow("Changed asset");
  });

  it("falls back for stale data and RPC failure, but rejects live deployments and invalid requests", async () => {
    market.mockImplementation(async (_, __, request) => {
      const quote = live(request);
      quote.block.timestamp -= 121;
      return quote;
    });
    expect((await quote()).source).toBe("demo-estimate");
    market.mockRejectedValue(new Error("RPC unavailable"));
    expect((await quote()).source).toBe("demo-estimate");
    await expect(
      quoteSandboxSwap(
        { ...config, preview: false },
        "USDC",
        "USDT",
        100n,
        50,
        new AbortController().signal,
      ),
    ).rejects.toThrow(/unavailable/);
    await expect(
      quoteSandboxSwap(
        config,
        "USDC",
        "USDT",
        100n,
        10000,
        new AbortController().signal,
      ),
    ).rejects.toThrow(/slippage/);
    await expect(
      quoteSandboxSwap(
        config,
        "USDC",
        "USDC",
        100n,
        50,
        new AbortController().signal,
      ),
    ).rejects.toThrow(/path/);
    await expect(
      quoteSandboxSwap(
        config,
        "USDC",
        "USDT",
        1n,
        50,
        new AbortController().signal,
      ),
    ).rejects.toThrow();
  });

  it.each([ethereum, base].map((network) => withDemoEth(network as Config)))(
    "supports every sandbox pair, with protected minimums and demo-only settlement on chain $chainId",
    async (network) => {
      market.mockRejectedValue(new Error("Offline"));
      for (const pair of demoPairs(network.chainId))
        for (const [from, to] of [
          pair,
          [...pair].reverse(),
        ] as (typeof pair)[]) {
          const amount = demoUnit(from);
          const quote = await quoteSandboxSwap(
            network as Config,
            from,
            to,
            amount,
            73,
            new AbortController().signal,
          );
          expect(quote.source).toBe("demo-estimate");
          expect(quote.assetsOut).toBeGreaterThan(0n);
          expect(quote.minAssetsOut).toBe((quote.assetsOut * 9927n) / 10000n);
          const state = initialDemo();
          state.balances[from] = amount * 2n;
          const operation = {
            kind: "swap" as const,
            token: from,
            to,
            amount,
            quote,
          };
          const next = applyDemoOperation(
            state,
            operation,
            "swap",
            Date.now(),
            network as Config,
          );
          expect(next.balances[to] - state.balances[to]).toBe(quote.assetsOut);
          expect(() =>
            applyDemoOperation(state, operation, "swap", Date.now(), {
              ...network,
              preview: false,
            } as Config),
          ).toThrow(/Refresh/);
        }
    },
  );
});
