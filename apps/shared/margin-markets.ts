/** Closing fee, in basis points of the gross collateral withdrawn at exit.
 * Live tickets always read the current value from the position's fee contract. */
export const INITIAL_MARGIN_FEE_BPS = 2;

/** Public read-only endpoints shared with the build's document policy. */
export const candleOrigin = "https://api.geckoterminal.com";
export const ethereumMarketFallback = "https://eth.drpc.org";

/** Dependencies of the optional margin adapters. Ethereum stakes through
 * Lido. Base buys bridged wstETH on the WETH market instead. */
export const marginNetworks = {
  1: {
    aave: "0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2",
    factory: "0x1F98431c8aD98523631AE4a59f267346ea31F984",
    quoter: "0x61fFE014bA17989E743c5F6cB21bF9697530B21e",
    WETH: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
    USDC: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    wstETH: "0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0",
    dataProvider: "0x2dAd8162A989cd99D673dE4425Bb2298Db1E1aA2",
    stake: true,
  },
  8453: {
    aave: "0xA238Dd80C259a72e81d7e4664a9801593F98d1c5",
    factory: "0x33128a8fC17869897dcE68Ed026d694621f6FDfD",
    quoter: "0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a",
    WETH: "0x4200000000000000000000000000000000000006",
    USDC: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    wstETH: "0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452",
    dataProvider: "0x0C6BC4a12039788be08F87e87Cff87FEDbd1D386",
    stake: false,
  },
} as const;

export type MarginNetwork =
  (typeof marginNetworks)[keyof typeof marginNetworks];
/** Reserve keys are unique within the block-pinned market snapshot. Trading
 * always uses the reserve's address and on-chain decimals. */
export type MarginToken = string;
export function isMarginSymbol(symbol: unknown): symbol is MarginToken {
  return (
    typeof symbol === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9_.-]{0,23}$/.test(symbol) &&
    !(symbol in Object.prototype) &&
    symbol !== "ETH"
  );
}
export interface Instrument {
  base: MarginToken;
  quote: MarginToken;
}
export const ethUsdc: Instrument = { base: "WETH", quote: "USDC" };
export const stakedEther: Instrument = { base: "wstETH", quote: "WETH" };
export type MarginSide = "long" | "short" | "loop";
export type MarginFunding = "wallet" | "seal";

/** The wallet may keep several generations for recovery and settlement.
 * At most one generation per deployment accepts new positions. */
export interface MarginDeployment {
  walletAdapter: string;
  poolAdapter: string;
  sponsor: string;
  fees: string;
  fromBlock: number;
  creationTxs: string[];
  codeHashes: Record<string, string>;
  open: boolean;
}

export function marginNetwork(chain: number): MarginNetwork | undefined {
  return chain === 1 || chain === 8453 ? marginNetworks[chain] : undefined;
}

export function marginPair(
  network: MarginNetwork,
  side: MarginSide,
  instrument: Instrument = ethUsdc,
) {
  const stake = side === "loop" && network.stake;
  const { base, quote } = side === "loop" ? stakedEther : instrument;
  const [collateral, debt] = side === "short" ? [quote, base] : [base, quote];
  return {
    base,
    quote,
    side,
    stake,
    collateral,
    debt,
    input: stake ? debt : collateral,
    poolFee: side === "loop" ? 100 : 500,
  };
}

export const marginDecimals = (token: "USDC" | "WETH" | "wstETH" | "ETH") =>
  token === "USDC" ? 6 : 18;
