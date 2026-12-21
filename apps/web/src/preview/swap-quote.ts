import * as providers from "ethers";
import {
  quoteUniswapV3,
  sealSwapPaths,
  swapMinimumReceived,
  swapQuoteSession,
  type V3Quote,
} from "../quote";
import type { Config } from "../types";
import {
  DEMO_USD_PRICES,
  demoAmountLimit,
  demoUnit,
  type DemoTokenSymbol,
} from "./markets";
import type { SandboxSwapQuote } from "./swap-quote-types";
import { SWAP_QUOTE_LIFETIME_SECONDS } from "../slippage";

export const SANDBOX_QUOTE_TIMEOUT_MS = 8000;
const DEMO_PRICE_IMPACT_BPS = 50n;

export async function quoteSandboxSwap(
  config: Config,
  source: DemoTokenSymbol,
  destination: DemoTokenSymbol,
  amountIn: bigint,
  slippageBps: number,
  signal: AbortSignal,
): Promise<SandboxSwapQuote> {
  signal.throwIfAborted();
  if (!config.preview || !config.marketSwap)
    throw new Error("Live swap quotes are unavailable for this sandbox.");
  const tokenIn = config.tokens.find(
    (token) => token.symbol === source,
  )?.address;
  const tokenOut = config.tokens.find(
    (token) => token.symbol === destination,
  )?.address;
  if (!tokenIn || !tokenOut) throw new Error("Unsupported swap asset.");
  if (amountIn <= 0n || amountIn > demoAmountLimit(source))
    throw new Error("Invalid swap amount.");
  swapMinimumReceived(10000n, slippageBps);
  const candidates = sealSwapPaths(config.marketSwap.pools, tokenIn, tokenOut);
  if (!candidates.length)
    throw new Error("No approved swap path is available.");
  // This is a fixed public endpoint, not a wallet provider. The SDK still checks
  // its chain explicitly once per review, without ethers repeating it per call.
  const provider = new providers.JsonRpcProvider(
    Object.assign(new providers.FetchRequest(config.rpcUrl), {
      timeout: SANDBOX_QUOTE_TIMEOUT_MS,
    }),
    config.chainId,
    { ...{ staticNetwork: true }, cacheTimeout: -1, batchMaxCount: 1 },
  );
  const rpc = swapQuoteSession(provider);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  let onAbort: () => void;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, SANDBOX_QUOTE_TIMEOUT_MS);
  });
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => {
      controller.abort(signal.reason);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const quotes: V3Quote[] = [];
  try {
    const completed = Promise.allSettled(
      candidates.map(async (route) => {
        const quote = await quoteUniswapV3(
          rpc,
          {
            ...config.marketSwap!,
            chainId: BigInt(config.chainId),
          },
          {
            tokenIn,
            tokenOut,
            amountIn,
            slippageBps,
            maxAgeSeconds: SWAP_QUOTE_LIFETIME_SECONDS,
            uniswapPool: route.pools[0].pool,
            path: route.path,
          },
          controller.signal,
        );
        const age = Date.now() / 1000 - quote.block.timestamp;
        if (age <= 120 && age >= -30) quotes.push(quote);
      }),
    );
    await Promise.race([completed, deadline, cancelled]);
    signal.throwIfAborted();
    quotes.sort((a, b) =>
      a.assetsOut === b.assetsOut
        ? a.dexGasEstimate === b.dexGasEstimate
          ? 0
          : a.dexGasEstimate < b.dexGasEstimate
            ? -1
            : 1
        : a.assetsOut > b.assetsOut
          ? -1
          : 1,
    );
    // A slower alternative must not discard an already verified market quote.
    if (quotes[0]) return { ...quotes[0], source: "market" };
    const route = candidates[0];
    let assetsOut =
      (amountIn * DEMO_USD_PRICES[source] * demoUnit(destination)) /
      (DEMO_USD_PRICES[destination] * demoUnit(source));
    for (const pool of route.pools)
      assetsOut = (assetsOut * BigInt(1_000_000 - pool.fee)) / 1_000_000n;
    assetsOut = (assetsOut * (10000n - DEMO_PRICE_IMPACT_BPS)) / 10000n;
    return {
      source: "demo-estimate",
      chainId: BigInt(config.chainId),
      tokenIn,
      tokenOut,
      amountIn,
      path: route.path,
      slippageBps,
      assetsOut,
      minAssetsOut: swapMinimumReceived(assetsOut, slippageBps),
      priceImpactBps: DEMO_PRICE_IMPACT_BPS,
      expiresAt: BigInt(
        Math.floor(Date.now() / 1000) + SWAP_QUOTE_LIFETIME_SECONDS,
      ),
    };
  } finally {
    provider.destroy();
    clearTimeout(timer!);
    signal.removeEventListener("abort", onAbort!);
    controller.abort();
  }
}
