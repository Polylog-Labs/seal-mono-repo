import { en, t } from "../../shared/i18n/core";
import { Contract, ZeroAddress, type ContractRunner } from "ethers";
import sepolia from "../../../config/sepolia/relayer-pins.json" with { type: "json" };
import type { Config } from "./types";

/**
 * One-note fill through the route solver and a single Ethereum Uniswap V3 pool.
 * Other venues and paths use different amounts of gas.
 */
export const INTENT_FILL_GAS = 6_250_000n; // The solver budgets five million gas with 25% headroom.

const WEI_PER_ETH = 10n ** 18n;
/** USD prices become integers at this scale before they meet token amounts. */
const PRICE_SCALE = 10n ** 18n;

/**
 * What the solver's gas for one fill costs, in the buy token's base units: `gas × gasPrice` wei,
 * converted at the ETH and buy-token USD prices. Bought ETH (WETH) needs no price. Undefined
 * when a price or the gas price is missing.
 */
export function solverGasInBuyToken({
  gasPriceWei,
  buyDecimals,
  buyIsEth,
  ethUsd,
  buyUsd,
  gas = INTENT_FILL_GAS,
}: {
  gasPriceWei?: bigint;
  buyDecimals: number;
  buyIsEth: boolean;
  ethUsd?: number;
  buyUsd?: number;
  gas?: bigint;
}): bigint | undefined {
  if (gasPriceWei === undefined || gasPriceWei < 0n) return undefined;
  const wei = gas * gasPriceWei;
  const unit = 10n ** BigInt(buyDecimals);
  if (buyIsEth) return (wei * unit) / WEI_PER_ETH;
  if (!ethUsd || !buyUsd || !(ethUsd > 0) || !(buyUsd > 0)) return undefined;
  const ratio = ethUsd / buyUsd;
  if (!Number.isFinite(ratio)) return undefined;
  const scaled = BigInt(Math.round(ratio * Number(PRICE_SCALE)));
  return (wei * scaled * unit) / (WEI_PER_ETH * PRICE_SCALE);
}

/**
 * Where a market order's auction starts: the most a solver can credit the moment it is placed.
 * The solver swaps the sold tokens for `quoted`, pays its gas (`solverGas`, in the buy token) and
 * pays the protocol fee on top of the credit (`feeBps` of it, read from the intent adapter), so
 * the start is `(quoted − solverGas) / (1 + fee)`. Unknown gas counts as none.
 */
export function marketAuctionStart(
  quoted: bigint,
  feeBps: number,
  solverGas = 0n,
): bigint {
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps >= 10_000)
    throw new RangeError("Invalid protocol fee");
  const net = quoted > solverGas ? quoted - solverGas : 0n;
  return (net * 10_000n) / (10_000n + BigInt(feeBps));
}

/**
 * Smallest swap or limit order the app places, in USD, by chain. A fill costs its solver about
 * 1.4 million gas: on Ethereum that is tens of dollars, so a small order would never be worth
 * filling. Each relayer also refuses orders below its own, lower, minimum.
 */
export const MIN_ORDER_USD: Readonly<Record<number, number>> = {
  1: 250,
  8453: 10,
  11155111: 1,
};
export const DEFAULT_MIN_ORDER_USD = 10;

/** The minimum order on this deployment's chain; a local fork uses the chain it forks. */
export function minimumOrderUsd(config: Pick<Config, "chainId" | "fork">) {
  const chain = config.fork?.chainId ?? config.chainId;
  return MIN_ORDER_USD[chain] ?? DEFAULT_MIN_ORDER_USD;
}

/**
 * The order's size in USD: the sold amount at its price, else the bought amount at its price.
 * Undefined when neither is priced, and then no minimum is enforced: the relayer still checks.
 */
export function orderUsd(
  sell: { amount: number; usd?: number },
  buy: { amount: number; usd?: number },
): number | undefined {
  const value = (side: { amount: number; usd?: number }) =>
    side.usd && side.usd > 0 && Number.isFinite(side.amount) && side.amount > 0
      ? side.amount * side.usd
      : undefined;
  return value(sell) ?? value(buy);
}

/**
 * How far below the market a quote's amount after fees is, as a whole percentage, when it is at
 * least `threshold` below: the market is the reference USD prices of both tokens. A thin or
 * mispriced pool, or fees that are large beside a small order, give such a quote.
 */
export function belowMarketPercent(
  sell: { amount: number; usd?: number },
  buy: { amount: number; usd?: number },
  threshold = 0.1,
): number | undefined {
  if (!sell.usd || !buy.usd || !(sell.amount > 0) || !(buy.amount >= 0))
    return undefined;
  const given = sell.amount * sell.usd;
  const received = buy.amount * buy.usd;
  if (!Number.isFinite(given) || !Number.isFinite(received) || given <= 0)
    return undefined;
  // To a millionth, so float error never moves a quote across the threshold.
  const below = Math.round((1 - received / given) * 1e6) / 1e6;
  return below >= threshold ? Math.floor(below * 100) : undefined;
}

/** What a quote `percent` below the market says, on the ticket and in its review. */
export function belowMarketText(percent: number) {
  return percent >= 99
    ? t(
        "This quote returns almost nothing for what you sell, after fees. Check the amount before you swap.",
      )
    : t(
        "You receive about {percent}% less than the market price, after fees. Check the amount before you swap.",
        { percent: String(percent) },
      );
}

/** Three significant digits, rounded up, so the amount shown always meets the minimum. */
function roundUp(value: number) {
  const step = 10 ** (Math.floor(Math.log10(value)) - 2);
  return Number((Math.ceil(value / step) * step).toPrecision(3));
}

/** Why an order is too small to place, or undefined when it is not (or cannot be priced). */
export function minimumOrderText(
  usd: number | undefined,
  minimum: number,
  network: string,
  sell: { symbol: string; usd?: number },
): string | undefined {
  if (usd === undefined || usd >= minimum) return undefined;
  const least = sell.usd ? roundUp(minimum / sell.usd) : undefined;
  return least === undefined
    ? en`The minimum order on ${network} is $${minimum}. Solvers pay gas to fill an order, so smaller ones would not fill.`
    : en`The minimum order on ${network} is $${minimum} (about ${least} ${sell.symbol}). Solvers pay gas to fill an order, so smaller ones would not fill.`;
}

/** Uniswap's QuoterV2 on Ethereum mainnet (and so on a fork of it). */
export const ETHEREUM_QUOTER_V2 = "0x61fFE014bA17989E743c5F6cB21bF9697530B21e";
/** Fee tiers searched on Ethereum: every Uniswap V3 tier, as the relayer's solver does. */
export const ETHEREUM_FEE_TIERS = [100, 500, 3000, 10000] as const;
/** Ethereum's WETH and USDC: a pair may also be quoted through either, as solvers route it. */
export const ETHEREUM_VIA = [
  "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
  "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
] as const;
/** The tiers Sepolia's test markets have: 0.05% and 0.3%. */
export const SEPOLIA_FEE_TIERS = [500, 3000] as const;

const QUOTER_ABI = [
  "function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96)) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)",
];

export interface SwapQuoter {
  address: string;
  wrappedNative?: string;
  fees: readonly number[];
  /** Tokens a pair may also go through, two pools each on its best tier: the solvers' `via`. */
  via?: readonly string[];
}

/**
 * Price the ticket on the same venues the reference solver fills through. On the pinned Sepolia
 * release, faucet asset pairs use the seeded USDC hub. Its other pairs use Uniswap V3. Ethereum
 * and its forks use Uniswap V3 across all fee tiers. A deployment without a quoter uses a
 * manual minimum.
 */
export function swapQuoter(
  config: Config,
  sellAsset?: string,
  buyAsset?: string,
): SwapQuoter | undefined {
  const mock = config.walletDeployment?.mockMarkets?.exchange.quoter;
  if (mock) {
    const via = ["WETH", "USDC"].flatMap((symbol) => {
      const token = config.tokens.find((t) => t.symbol === symbol);
      return token ? [token.address] : [];
    });
    return {
      address: mock,
      fees: SEPOLIA_FEE_TIERS,
      via,
      wrappedNative:
        config.sealPool?.weth ??
        config.tokens.find((token) => token.symbol === "WETH")?.address,
    };
  }
  if (
    config.chainId === sepolia.chainId &&
    config.pool?.toLowerCase() === sepolia.pool.toLowerCase()
  ) {
    const { quoter, feeTiers, wrappedNative, via, mockMarket } = sepolia.solver;
    const offers = (token?: string) =>
      mockMarket.assets.some(
        (asset) => asset.toLowerCase() === token?.toLowerCase(),
      );
    if (offers(sellAsset) && offers(buyAsset)) {
      return {
        address: mockMarket.quoter,
        fees: [mockMarket.poolFee],
        wrappedNative,
        via: [mockMarket.hub],
      };
    }
    return { address: quoter, fees: feeTiers, wrappedNative, via };
  }
  const ethereum = (config.fork?.chainId ?? config.chainId) === 1;
  return ethereum
    ? {
        address: ETHEREUM_QUOTER_V2,
        fees: ETHEREUM_FEE_TIERS,
        via: ETHEREUM_VIA,
        wrappedNative: config.sealPool?.weth ?? ETHEREUM_VIA[0],
      }
    : undefined;
}

export interface BestOutput {
  amountOut: bigint;
  /** The tier of the first pool. */
  fee: number;
  /** The token a two-pool route goes through. */
  via?: string;
}

/** The best of the quoter's tiers for one pool: tiers without a pool or liquidity are skipped. */
async function bestTier(
  contract: Contract,
  fees: readonly number[],
  tokenIn: string,
  tokenOut: string,
  amountIn: bigint,
): Promise<{ amountOut: bigint; fee: number } | undefined> {
  const results = await Promise.allSettled(
    fees.map(async (fee) => {
      const [amountOut]: [bigint] =
        await contract.quoteExactInputSingle.staticCall([
          tokenIn,
          tokenOut,
          amountIn,
          fee,
          0,
        ]);
      return { amountOut, fee };
    }),
  );
  let best: { amountOut: bigint; fee: number } | undefined;
  for (const result of results)
    if (
      result.status === "fulfilled" &&
      result.value.amountOut > 0n &&
      (!best || result.value.amountOut > best.amountOut)
    )
      best = result.value;
  return best;
}

/**
 * Quote `amountIn` of `tokenIn` into `tokenOut` as a solver would route it, and keep the best
 * output: the direct pool on each of the quoter's tiers, and two pools through each `via` token,
 * each on its best tier. Undefined when no route quotes: then no solver can fill the pair, and
 * the ticket says so before anything is proved.
 */
export async function quoteBestOutput(
  runner: ContractRunner,
  quoter: SwapQuoter,
  sellAsset: string,
  buyAsset: string,
  amountIn: bigint,
): Promise<BestOutput | undefined> {
  // Only the exchange trades the wrapped token. The intent keeps the pool’s native position.
  const tokenIn = sellAsset === ZeroAddress ? quoter.wrappedNative : sellAsset;
  const tokenOut = buyAsset === ZeroAddress ? quoter.wrappedNative : buyAsset;
  if (!tokenIn || !tokenOut || amountIn <= 0n) return undefined;
  if (
    sellAsset !== buyAsset &&
    tokenIn.toLowerCase() === tokenOut.toLowerCase()
  )
    return { amountOut: amountIn, fee: 0 };
  const contract = new Contract(quoter.address, QUOTER_ABI, runner);
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const routes = await Promise.all([
    bestTier(contract, quoter.fees, tokenIn, tokenOut, amountIn),
    ...(quoter.via ?? [])
      .filter((token) => !same(token, tokenIn) && !same(token, tokenOut))
      .map(async (token): Promise<BestOutput | undefined> => {
        const first = await bestTier(
          contract,
          quoter.fees,
          tokenIn,
          token,
          amountIn,
        );
        if (!first) return undefined;
        const last = await bestTier(
          contract,
          quoter.fees,
          token,
          tokenOut,
          first.amountOut,
        );
        return (
          last && { amountOut: last.amountOut, fee: first.fee, via: token }
        );
      }),
  ]);
  let best: BestOutput | undefined;
  for (const route of routes)
    if (route && (!best || route.amountOut > best.amountOut)) best = route;
  return best;
}
