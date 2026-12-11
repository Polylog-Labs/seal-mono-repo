/**
 * Public market reads for the web app: Uniswap V3 quotes along an approved route
 * graph and Aave supply rates. Read-only; nothing here authorizes a private
 * withdrawal. Moved unchanged from the SDK's first-generation swap and yield
 * quote modules, which the web no longer imports.
 */
import * as utils from "ethers";

const BPS = 10_000n;
const V3_FEE_DENOMINATOR = 1_000_000n;
const Q192 = 1n << 192n;
const MIN_V3_SQRT_RATIO = 4_295_128_739n;
const MAX_V3_SQRT_RATIO =
  1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_342n;

/** The same integer minimum is displayed in both UIs and bound into the live action. */
export function swapMinimumReceived(
  assetsOut: bigint,
  slippageBps: number,
): bigint {
  if (
    !Number.isInteger(slippageBps) ||
    slippageBps < 0 ||
    slippageBps >= 10_000
  )
    throw new Error("Invalid swap slippage");
  if (assetsOut <= 0n || assetsOut >= 1n << 256n)
    throw new Error("Invalid swap output");
  const minimum = (assetsOut * (10_000n - BigInt(slippageBps))) / 10_000n;
  if (minimum === 0n) throw new Error("Swap output is too small to protect");
  return minimum;
}

function address(value: string): void {
  if (!utils.isAddress(value) || BigInt(value) === 0n)
    throw new RangeError("Invalid swap address");
}

/** Canonical, bounded Uniswap V3 path. Repeated tokens (and consequently cycles) are forbidden. */
export function decodeSwapPath(
  path: string,
): { tokenIn: string; tokenOut: string; fee: number }[] {
  if (path === "0x") return [];
  if (!/^0x[0-9a-f]+$/i.test(path) || path.length % 2 !== 0)
    throw new RangeError("Invalid swap path");
  const bytes = (path.length - 2) / 2;
  if (bytes < 43 || bytes > 89 || (bytes - 20) % 23 !== 0)
    throw new RangeError("Invalid swap hop count");
  const hops: { tokenIn: string; tokenOut: string; fee: number }[] = [];
  const seen = new Set<string>();
  for (let i = 2; i + 86 <= path.length; i += 46) {
    const tokenIn = utils.getAddress(`0x${path.slice(i, i + 40)}`);
    const tokenOut = utils.getAddress(`0x${path.slice(i + 46, i + 86)}`);
    address(tokenIn);
    address(tokenOut);
    if (i === 2) seen.add(tokenIn.toLowerCase());
    if (seen.has(tokenOut.toLowerCase()))
      throw new RangeError("Cyclic swap path");
    seen.add(tokenOut.toLowerCase());
    hops.push({
      tokenIn,
      tokenOut,
      fee: parseInt(path.slice(i + 40, i + 46), 16),
    });
  }
  return hops;
}

export interface SealSwapRoute {
  pool: string;
  tokenA: string;
  tokenB: string;
  fee: number;
}
export interface SealQuoteBlock {
  number: number;
  hash: string | null;
  timestamp: number;
}
export interface SealQuoteRpc {
  send(method: string, params: unknown[]): Promise<unknown>;
  call(transaction: {
    to: string;
    data: string;
    from?: string;
    blockTag: number;
  }): Promise<string>;
  getBlock(blockTag: "latest" | number): Promise<SealQuoteBlock | null>;
}

/** Share immutable reads across routes in one review. Create a new session for every review. */
export function swapQuoteSession(rpc: SealQuoteRpc): SealQuoteRpc {
  let chain: Promise<unknown> | undefined;
  let head: Promise<SealQuoteBlock | null> | undefined;
  const calls = new Map<string, Promise<string>>();
  return {
    send: (method, params) =>
      method === "eth_chainId" && params.length === 0
        ? (chain ??= rpc.send(method, params))
        : rpc.send(method, params),
    getBlock: (tag) => {
      if (tag === "latest") return (head ??= rpc.getBlock(tag));
      // Never cache the final canonical check: a reorg must invalidate the quote.
      return rpc.getBlock(tag);
    },
    call: (transaction) => {
      const { blockTag } = transaction;
      const key = `${blockTag}:${transaction.from?.toLowerCase() ?? ""}:${transaction.to.toLowerCase()}:${transaction.data.toLowerCase()}`;
      let result = calls.get(key);
      if (!result) {
        result = rpc.call({ ...transaction, blockTag: blockTag });
        calls.set(key, result);
      }
      return result;
    },
  };
}

const recentSessions = new WeakMap<
  SealQuoteRpc,
  { at: number; session: SealQuoteRpc }
>();
/** Reuse pinned public reads during typing; canonical checks remain uncached. */
export function sharedSwapQuoteSession(rpc: SealQuoteRpc): SealQuoteRpc {
  const previous = recentSessions.get(rpc);
  if (previous && performance.now() - previous.at < 1000)
    return previous.session;
  const session = swapQuoteSession(rpc);
  recentSessions.set(rpc, { at: performance.now(), session });
  return session;
}

/** A first-generation swap review, kept only so saved transaction jobs keep their type. */
export interface SealSwapQuoteRequest {
  /** Reviewed external recipe; no SealSwapAdapter fee. Cannot be submitted as a normal swap. */
  externalRecipe?: boolean;
  path?: string;
  uniswapPool: string;
  tokenIn: string;
  tokenOut: string;
  amountIn: bigint;
  sourceShares: bigint;
  relayerFee: bigint;
  slippageBps: number;
  maxAgeSeconds: number;
}
export interface SealSwapQuote extends SealSwapQuoteRequest {
  chainId: bigint;
  pool: string;
  adapter: string;
  poolFee: number;
  block: SealQuoteBlock;
  expiresAt: bigint;
  sqrtPriceLimitX96: bigint;
  assetsOut: bigint;
  minAssetsOut: bigint;
  minSharesOut: bigint;
  redeemedAssets: bigint;
  estimatedRefund: bigint;
  protocolFee: bigint;
  protocolFeeBps?: bigint;
  relayerPrivacyFee?: bigint;
  totalDebit: bigint;
  priceImpactBps: bigint;
  sourcePolicyVersion: bigint;
  destinationPolicyVersion: bigint;
  /** Only v3 execution, excluding proof, redemption, funding, relay overhead and chain data fees. */
  dexGasEstimate: bigint;
}

const QUOTER_ABI = new utils.Interface([
  "function factory() view returns (address)",
  "function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96)) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)",
]);
const FACTORY_ABI = new utils.Interface([
  "function getPool(address,address,uint24) view returns (address)",
]);
const DEX_ABI = new utils.Interface([
  "function slot0() view returns (uint160 sqrtPriceX96,int24 tick,uint16 observationIndex,uint16 observationCardinality,uint16 observationCardinalityNext,uint8 feeProtocol,bool unlocked)",
]);

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const integer = (value: { toString(): string }) => BigInt(value.toString());
function requireAddress(value: string) {
  if (!utils.isAddress(value) || BigInt(value) === 0n)
    throw new Error("Invalid swap deployment or asset address");
}

/** Enumerate simple paths through the approved graph, bounded to three hops and 32 candidates. */
export function sealSwapPaths(
  routes: readonly SealSwapRoute[],
  tokenIn: string,
  tokenOut: string,
): { path: string; pools: SealSwapRoute[] }[] {
  if (routes.length > 128) throw new Error("Too many configured swap pools");
  const result: { path: string; pools: SealSwapRoute[] }[] = [];
  const visit = (
    token: string,
    seen: Set<string>,
    path: string,
    pools: SealSwapRoute[],
  ) => {
    if (pools.length === 3 || result.length === 32) return;
    for (const route of routes) {
      const next = same(route.tokenA, token)
        ? route.tokenB
        : same(route.tokenB, token)
          ? route.tokenA
          : undefined;
      if (!next || seen.has(next.toLowerCase())) continue;
      requireAddress(next);
      if (
        !Number.isInteger(route.fee) ||
        route.fee < 0 ||
        route.fee >= 1_000_000
      )
        throw new Error("Invalid pool fee");
      const encoded =
        path +
        route.fee.toString(16).padStart(6, "0") +
        next.slice(2).toLowerCase();
      const hops = [...pools, route];
      if (same(next, tokenOut)) result.push({ path: encoded, pools: hops });
      else visit(next, new Set([...seen, next.toLowerCase()]), encoded, hops);
      if (result.length === 32) return;
    }
  };
  requireAddress(tokenIn);
  requireAddress(tokenOut);
  visit(tokenIn, new Set([tokenIn.toLowerCase()]), tokenIn.toLowerCase(), []);
  return result.sort(
    (a, b) => a.pools.length - b.pools.length || a.path.localeCompare(b.path),
  );
}

function selectRoute(deployment: V3QuoteDeployment, request: V3QuoteRequest) {
  for (const value of [
    deployment.factory,
    deployment.quoter,
    request.uniswapPool,
    request.tokenIn,
    request.tokenOut,
  ])
    requireAddress(value);
  if (deployment.chainId <= 0n) throw new Error("Invalid quote chain");
  if (same(request.tokenIn, request.tokenOut))
    throw new Error("Swap assets must differ");
  const candidates = sealSwapPaths(
    deployment.pools,
    request.tokenIn,
    request.tokenOut,
  ).filter((candidate) => same(candidate.pools[0].pool, request.uniswapPool));
  const selected =
    request.path && request.path !== "0x"
      ? candidates.find((candidate) => same(candidate.path, request.path!))
      : candidates.find((candidate) => candidate.pools.length === 1);
  if (!selected) throw new Error("Assets do not match the approved swap route");
  if (
    deployment.pools.filter((route) => same(route.pool, request.uniswapPool))
      .length !== 1
  )
    throw new Error("Swap route is missing or ambiguous");
  return { routes: selected.pools, hops: decodeSwapPath(selected.path) };
}

export interface V3QuoteDeployment {
  chainId: bigint;
  factory: string;
  quoter: string;
  pools: readonly SealSwapRoute[];
}
export type V3QuoteRequest = Pick<
  SealSwapQuoteRequest,
  | "tokenIn"
  | "tokenOut"
  | "amountIn"
  | "slippageBps"
  | "maxAgeSeconds"
  | "uniswapPool"
  | "path"
>;
export interface V3Quote extends V3QuoteRequest {
  chainId: bigint;
  block: SealQuoteBlock;
  expiresAt: bigint;
  assetsOut: bigint;
  minAssetsOut: bigint;
  priceImpactBps: bigint;
  dexGasEstimate: bigint;
}
type QuoteRead = (
  target: string,
  abi: utils.Interface,
  method: string,
  args?: unknown[],
) => Promise<utils.Result>;

async function quoteV3Trade(
  read: QuoteRead,
  quoter: string,
  routes: readonly SealSwapRoute[],
  hops: ReturnType<typeof decodeSwapPath>,
  amountIn: bigint,
) {
  // Hop outputs depend on the previous hop; spot prices do not.
  const [trade, spots] = await Promise.all([
    (async () => {
      let amountOut = amountIn,
        gasEstimate = 0n;
      for (const hop of hops) {
        const limit =
          BigInt(hop.tokenIn) < BigInt(hop.tokenOut)
            ? MIN_V3_SQRT_RATIO + 1n
            : MAX_V3_SQRT_RATIO - 1n;
        const result = await read(quoter, QUOTER_ABI, "quoteExactInputSingle", [
          { ...hop, amountIn: amountOut, sqrtPriceLimitX96: limit },
        ]);
        if (integer(result.sqrtPriceX96After) === limit)
          throw new Error(
            "Swap quote reaches the price boundary; a full fill is unavailable",
          );
        amountOut = integer(result.amountOut);
        gasEstimate += integer(result.gasEstimate);
      }
      return { amountOut, gasEstimate };
    })(),
    Promise.all(routes.map((route) => read(route.pool, DEX_ABI, "slot0"))),
  ]);
  let spotOut = amountIn;
  for (const [i, hop] of hops.entries()) {
    const price = integer(spots[i].sqrtPriceX96) ** 2n;
    if (!price) throw new Error("Swap pool is not initialized");
    spotOut =
      (spotOut * (V3_FEE_DENOMINATOR - BigInt(hop.fee))) / V3_FEE_DENOMINATOR;
    spotOut =
      BigInt(hop.tokenIn) < BigInt(hop.tokenOut)
        ? (spotOut * price) / Q192
        : (spotOut * Q192) / price;
  }
  return { ...trade, spotOut };
}

/** Public market quote only: it cannot authorize a private withdrawal. */
export async function quoteUniswapV3(
  rpc: SealQuoteRpc,
  deployment: V3QuoteDeployment,
  request: V3QuoteRequest,
  signal?: AbortSignal,
): Promise<V3Quote> {
  deployment = {
    ...deployment,
    pools: deployment.pools.map((route) => ({ ...route })),
  };
  request = { ...request };
  signal?.throwIfAborted();
  if (
    request.amountIn <= 0n ||
    request.amountIn >= 1n << 255n ||
    !Number.isSafeInteger(request.maxAgeSeconds) ||
    request.maxAgeSeconds <= 0
  )
    throw new Error("Invalid swap quote request");
  swapMinimumReceived(10_000n, request.slippageBps);
  const { routes, hops } = selectRoute(deployment, request);
  const [chainId, block] = await Promise.all([
    rpc.send("eth_chainId", []),
    rpc.getBlock("latest"),
  ]);
  if (BigInt(String(chainId)) !== deployment.chainId)
    throw new Error("Swap RPC is on the wrong chain");
  if (
    !block?.hash ||
    !Number.isSafeInteger(block.number) ||
    !Number.isSafeInteger(block.timestamp)
  )
    throw new Error("Canonical quote block is unavailable");
  const read: QuoteRead = async (target, abi, method, args = []) => {
    signal?.throwIfAborted();
    const result = await rpc.call({
      ...{ to: target, data: abi.encodeFunctionData(method, args) },
      blockTag: block.number,
    });
    signal?.throwIfAborted();
    return abi.decodeFunctionResult(method, result);
  };
  const [[factory, ...pools], trade] = await Promise.all([
    Promise.all([
      read(deployment.quoter, QUOTER_ABI, "factory"),
      ...routes.map((route, i) =>
        read(deployment.factory, FACTORY_ABI, "getPool", [
          hops[i].tokenIn,
          hops[i].tokenOut,
          route.fee,
        ]),
      ),
    ]),
    quoteV3Trade(read, deployment.quoter, routes, hops, request.amountIn),
  ]);
  if (
    !same(factory[0], deployment.factory) ||
    pools.some((pool, i) => !same(pool[0], routes[i].pool))
  )
    throw new Error("Swap route is noncanonical");
  const minAssetsOut = swapMinimumReceived(
    trade.amountOut,
    request.slippageBps,
  );
  const canonical = await rpc.getBlock(block.number);
  signal?.throwIfAborted();
  if (canonical?.hash !== block.hash)
    throw new Error("Quote block changed; refresh the quote");
  return {
    ...request,
    chainId: deployment.chainId,
    // Ethers blocks retain their provider. Only persist the reviewed checkpoint,
    // so the quote can be copied safely before proof generation.
    block: {
      number: block.number,
      hash: block.hash,
      timestamp: block.timestamp,
    },
    expiresAt: BigInt(block.timestamp) + BigInt(request.maxAgeSeconds),
    assetsOut: trade.amountOut,
    minAssetsOut,
    priceImpactBps:
      trade.spotOut > trade.amountOut
        ? ((trade.spotOut - trade.amountOut) * BPS) / trade.spotOut
        : 0n,
    dexGasEstimate: trade.gasEstimate,
  };
}
