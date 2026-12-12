import { swapEstimateRpc } from "./rpc";
import { quoteUniswapV3, sealSwapPaths, sharedSwapQuoteSession } from "./quote";
import type { Config, TokenSymbol } from "./types";
import { quoteSandboxSwap } from "./preview/swap-quote";
import {
  DEFAULT_SLIPPAGE,
  parseSlippageBps,
  SWAP_QUOTE_LIFETIME_SECONDS,
} from "./slippage";

/** Read-only estimate; funding, fees and execution bounds are reviewed in the modal. */
export async function readSwapEstimate(
  config: Config,
  source: TokenSymbol,
  destination: TokenSymbol,
  amountIn: bigint,
  signal: AbortSignal,
  slippageBps = parseSlippageBps(DEFAULT_SLIPPAGE)!,
) {
  if (config.preview) {
    const quote = await quoteSandboxSwap(
      config,
      source,
      destination,
      amountIn,
      slippageBps,
      signal,
    );
    return {
      assetsOut: quote.assetsOut,
      simulated: quote.source === "demo-estimate",
    };
  }
  signal.throwIfAborted();
  const deployment = config.swap;
  if (!deployment) throw new Error("Swaps are unavailable on this network.");
  const tokenIn = config.tokens.find((t) => t.symbol === source)!.address;
  const tokenOut = config.tokens.find((t) => t.symbol === destination)!.address;
  const rpc = sharedSwapQuoteSession(swapEstimateRpc(config));
  const results = await Promise.allSettled(
    sealSwapPaths(deployment.pools, tokenIn, tokenOut).map((route) =>
      quoteUniswapV3(
        rpc,
        { ...deployment, chainId: BigInt(config.chainId) },
        {
          tokenIn,
          tokenOut,
          amountIn,
          slippageBps,
          maxAgeSeconds: SWAP_QUOTE_LIFETIME_SECONDS,
          uniswapPool: route.pools[0].pool,
          path: route.path,
        },
        signal,
      ),
    ),
  );
  signal.throwIfAborted();
  const quotes = results
    .flatMap((result) => (result.status === "fulfilled" ? [result.value] : []))
    .filter((quote) => {
      const age = Date.now() / 1000 - quote.block.timestamp;
      return config.local || (age >= -30 && age <= 120);
    });
  quotes.sort((a, b) =>
    a.assetsOut > b.assetsOut ? -1 : a.assetsOut < b.assetsOut ? 1 : 0,
  );
  if (!quotes.length)
    throw new Error("Quote unavailable. Try again in the review.");
  return { assetsOut: quotes[0].assetsOut, simulated: false };
}
