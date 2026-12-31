import { t } from "../../shared/i18n/core";
import { marginNetworks } from "../../shared/margin-markets";
import {
  quoteNetworkFee,
  type NetworkFeeRpc,
} from "@seal-pool/sdk/network-fees";
import { Contract, ZeroAddress, type ContractRunner } from "ethers";
import sepolia from "../../../config/sepolia/relayer-pins.json" with { type: "json" };
import { recentGas } from "./recent-gas";
import type { Config } from "./types";

// Match the single-route solver's FILL_GAS and FILL_BYTES and the 25% headroom
// in intent-service-rs/src/transport/book.rs. Ethereum's route planner can override gas.
const fillGas = 5_000_000n;
const withHeadroom = (n: bigint) => (n * 5n + 3n) / 4n;
export const INTENT_FILL_GAS = withHeadroom(fillGas);

/** Match the solver's next base fee plus the median priority paid.
 * eth_gasPrice alone can omit the tip that makes a small order fillable. */
export async function fillGasPrice(
  rpc: Pick<NetworkFeeRpc, "send">,
  chainId: number,
): Promise<bigint | undefined> {
  if (chainId === 1 || chainId === 8453) {
    const fees = await recentGas(rpc, "latest", false).catch(() => undefined);
    if (fees?.nextBaseFee && fees.priority >= 0n)
      return fees.nextBaseFee + fees.priority;
  }
  return rpc
    .send("eth_gasPrice", [])
    .then((price) => BigInt(String(price)))
    .catch(() => undefined);
}

/** Base also pays for posting the fill to L1 and the operator fee. */
export async function fillDataFees(
  rpc: NetworkFeeRpc,
  config: Config,
  gasPriceWei?: bigint,
) {
  if (config.networkFees?.model !== "op-stack") return 0n;
  if (!gasPriceWei) throw new Error("Missing Base gas price.");
  const { l1DataWei, operatorWei } = await quoteNetworkFee(
    rpc,
    { ...config.networkFees, chainId: BigInt(config.chainId) },
    {
      gasLimit: fillGas,
      maxFeePerGas: gasPriceWei,
      unsignedTransactionSize: 96_000,
    },
  );
  return withHeadroom(l1DataWei + operatorWei);
}

const WEI_PER_ETH = 10n ** 18n;
/** USD prices become integers at this scale before they meet token amounts. */
const PRICE_SCALE = 10n ** 18n;

/**
 * What the solver's gas for one fill costs, in the buy token's base units: execution and data fees,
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
  dataFees = 0n,
  chainId,
}: {
  gasPriceWei?: bigint;
  buyDecimals: number;
  buyIsEth: boolean;
  ethUsd?: number;
  buyUsd?: number;
  gas?: bigint;
  dataFees?: bigint;
  chainId?: number;
}): bigint | undefined {
  if (gasPriceWei === undefined || gasPriceWei < 0n) return undefined;
  const cost = gas * gasPriceWei + dataFees;
  // The standard mainnet solver needs 10% over its estimated network cost.
  // Match transport/book.rs before applying the user's slippage.
  const wei =
    chainId === 1 || chainId === 8453 ? (cost * 11n + 9n) / 10n : cost;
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

/** Uniswap V3 tiers searched by the solver on Ethereum and Base. */
const V3_FEE_TIERS = [100, 500, 3000, 10000] as const;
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
 * release, faucet asset pairs use the seeded USDC hub. Its other pairs use Uniswap V3. Ethereum,
 * Base and their forks use Uniswap V3 across all fee tiers. A deployment without a quoter uses a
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
  const chain = config.fork?.chainId ?? config.chainId;
  if (chain !== 1 && chain !== 8453) return undefined;
  const { quoter, WETH, USDC } = marginNetworks[chain];
  return {
    address: quoter,
    fees: V3_FEE_TIERS,
    via: [WETH, USDC],
    wrappedNative: config.sealPool?.weth ?? WETH,
  };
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
