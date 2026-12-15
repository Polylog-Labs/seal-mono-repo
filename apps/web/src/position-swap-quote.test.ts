import { describe, expect, it } from "vitest";
import { Interface, getAddress, type ContractRunner } from "ethers";
import type { Config } from "./types";
import sepolia from "../../../config/sepolia/relayer-pins.json" with { type: "json" };
import {
  belowMarketPercent,
  belowMarketText,
  DEFAULT_MIN_ORDER_USD,
  ETHEREUM_FEE_TIERS,
  ETHEREUM_QUOTER_V2,
  ETHEREUM_VIA,
  SEPOLIA_FEE_TIERS,
  INTENT_FILL_GAS,
  marketAuctionStart,
  minimumOrderText,
  minimumOrderUsd,
  orderUsd,
  quoteBestOutput,
  solverGasInBuyToken,
  swapQuoter,
} from "./position-swap-quote";

const quoterAbi = new Interface([
  "function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96)) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)",
]);
const USDC = getAddress("0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"),
  WETH = getAddress("0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2"),
  DAI = getAddress("0x6b175474e89094c44da98b954eedeac495271d0f"),
  WSTETH = getAddress("0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0");

/**
 * A provider that answers QuoterV2 calls: USDC to WETH from a table of fee tier to output, other
 * pools from `pools` ("in>out:fee" to what an amount returns). Missing pools revert.
 */
function mockQuoter(
  outputs: Record<number, bigint>,
  pools: Record<string, (amountIn: bigint) => bigint> = {},
) {
  const calls: {
    to: string;
    fee: number;
    amountIn: bigint;
    pair: string;
  }[] = [];
  const runner = {
    provider: null,
    call: async (tx: { to: string; data: string }) => {
      const [params] = quoterAbi.decodeFunctionData(
        "quoteExactInputSingle",
        tx.data,
      );
      const fee = Number(params.fee);
      const pair = `${params.tokenIn}>${params.tokenOut}`;
      calls.push({
        to: getAddress(tx.to),
        fee,
        amountIn: params.amountIn,
        pair,
      });
      expect(params.sqrtPriceLimitX96).toBe(0n);
      const out =
        pair === `${USDC}>${WETH}`
          ? outputs[fee]
          : pools[`${pair}:${fee}`]?.(params.amountIn);
      if (out === undefined) throw new Error("execution reverted");
      return quoterAbi.encodeFunctionResult("quoteExactInputSingle", [
        out,
        1n,
        1,
        90000n,
      ]);
    },
  } as unknown as ContractRunner;
  return { runner, calls };
}

const config = (overrides: Partial<Config>) =>
  ({ chainId: 1, tokens: [], ...overrides }) as unknown as Config;

describe("swap ticket quoter", () => {
  it("uses Uniswap QuoterV2 on Ethereum and on an Ethereum fork, across fee tiers", () => {
    const mainnet = swapQuoter(config({ chainId: 1 }));
    expect(mainnet).toEqual({
      address: ETHEREUM_QUOTER_V2,
      fees: ETHEREUM_FEE_TIERS,
      via: ETHEREUM_VIA,
      wrappedNative: ETHEREUM_VIA[0],
    });
    // Every Uniswap V3 tier, as the relayer's solver compares them.
    expect(ETHEREUM_FEE_TIERS).toEqual([100, 500, 3000, 10000]);
    expect(
      swapQuoter(
        config({
          chainId: 31337,
          fork: { chainId: 1, blockNumber: 1, blockHash: "0x" },
        }),
      ),
    ).toEqual(mainnet);
  });

  it("keeps Sepolia's mock quoter and quotes nothing on other chains", () => {
    // The test markets' two tiers, through their WETH and USDC.
    expect(
      swapQuoter(
        config({
          chainId: 11155111,
          tokens: [
            { symbol: "USDC", address: "0xusdc" },
            { symbol: "DAI", address: "0xdai" },
            { symbol: "WETH", address: "0xweth" },
          ] as never,
          walletDeployment: {
            mockMarkets: { exchange: { quoter: "0xquoter" } },
          } as never,
        }),
      ),
    ).toEqual({
      address: "0xquoter",
      fees: SEPOLIA_FEE_TIERS,
      via: ["0xweth", "0xusdc"],
      wrappedNative: "0xweth",
    });
    expect(SEPOLIA_FEE_TIERS).toEqual([500, 3000]);
    expect(swapQuoter(config({ chainId: 11155111 }))).toBeUndefined();
    expect(
      swapQuoter(
        config({
          chainId: 31337,
          fork: { chainId: 8453, blockNumber: 1, blockHash: "0x" },
        }),
      ),
    ).toBeUndefined();
    expect(swapQuoter(config({ chainId: 31337 }))).toBeUndefined();
  });

  it("keeps the best output and skips tiers without a pool", async () => {
    const { runner, calls } = mockQuoter({
      500: 399_000000000000000n,
      3000: 401_000000000000000n,
    });
    const best = await quoteBestOutput(
      runner,
      swapQuoter(config({ chainId: 1 }))!,
      USDC,
      WETH,
      1_000_000000n,
    );
    expect(best).toEqual({ amountOut: 401_000000000000000n, fee: 3000 });
    // WETH and USDC are the pair itself: only the direct pool is asked.
    expect(calls.map((call) => call.fee).sort((a, b) => a - b)).toEqual([
      100, 500, 3000, 10000,
    ]);
    expect(calls.every((call) => call.to === ETHEREUM_QUOTER_V2)).toBe(true);
    expect(calls.every((call) => call.amountIn === 1_000_000000n)).toBe(true);
  });

  it("uses the funded mock markets only when both assets are in the Sepolia venue", () => {
    const { solver, pool, chainId } = sepolia;
    const deployment = config({ pool, chainId });
    const [usdc, usdt, wbtc, wsteth, eurc] = solver.mockMarket.assets;
    for (const token of [wsteth, eurc]) {
      expect(swapQuoter(deployment, token.toLowerCase(), wbtc)).toEqual({
        address: solver.mockMarket.quoter,
        fees: [solver.mockMarket.poolFee],
        via: [usdc],
        wrappedNative: solver.wrappedNative,
      });
    }
    expect(
      swapQuoter(
        deployment,
        "0x0000000000000000000000000000000000000000",
        usdt,
      ),
    ).toEqual({
      address: solver.quoter,
      fees: solver.feeTiers,
      via: solver.via,
      wrappedNative: solver.wrappedNative,
    });
    expect(
      swapQuoter({ ...deployment, pool: WETH }, usdc, usdt),
    ).toBeUndefined();
  });

  it("routes through WETH or USDC when there is no direct pool, or when that returns more", async () => {
    const mainnet = swapQuoter(config({ chainId: 1 }))!;
    // DAI and wstETH have no pool of their own: DAI to WETH at 0.05%, WETH to wstETH at 0.01%.
    const pools = {
      [`${DAI}>${WETH}:500`]: (amount: bigint) => amount / 4000n,
      [`${DAI}>${WETH}:3000`]: (amount: bigint) => amount / 4100n,
      [`${WETH}>${WSTETH}:100`]: (amount: bigint) => (amount * 82n) / 100n,
      [`${DAI}>${USDC}:100`]: (amount: bigint) => amount / 10n ** 12n,
      [`${USDC}>${WSTETH}:500`]: (amount: bigint) => amount * 10n ** 8n,
    };
    const { runner, calls } = mockQuoter({}, pools);
    const amount = 4000_000000000000000000n;
    const best = await quoteBestOutput(runner, mainnet, DAI, WSTETH, amount);
    expect(best).toEqual({
      amountOut: ((amount / 4000n) * 82n) / 100n,
      fee: 500,
      via: ETHEREUM_VIA[0],
    });
    // The second pool is quoted for what the first returns.
    expect(
      calls.find((call) => call.pair === `${WETH}>${WSTETH}`)?.amountIn,
    ).toBe(amount / 4000n);
    // A direct pool that returns more wins.
    const direct = mockQuoter(
      {},
      { ...pools, [`${DAI}>${WSTETH}:3000`]: () => 10n ** 18n },
    );
    expect(
      await quoteBestOutput(direct.runner, mainnet, DAI, WSTETH, amount),
    ).toEqual({ amountOut: 10n ** 18n, fee: 3000 });
  });

  it("returns nothing when no tier quotes", async () => {
    const { runner } = mockQuoter({});
    await expect(
      quoteBestOutput(
        runner,
        swapQuoter(config({ chainId: 1 }))!,
        USDC,
        WETH,
        1n,
      ),
    ).resolves.toBeUndefined();
  });
});

describe("market auction start", () => {
  it("includes the solver headroom in the default estimate", () => {
    expect(INTENT_FILL_GAS).toBe((5_000_000n * 125n) / 100n);
  });

  it("converts the solver's gas into the buy token", () => {
    const gwei = 10n ** 9n;
    // 1,400,000 gas at 10 gwei is 0.014 ETH.
    const gas = 1_400_000n;
    expect(
      solverGasInBuyToken({
        gasPriceWei: 10n * gwei,
        buyDecimals: 18,
        buyIsEth: true,
        gas,
      }),
    ).toBe(14_000_000_000_000_000n);
    // At $3,000 per ETH that is $42, in USDC's six decimals.
    expect(
      solverGasInBuyToken({
        gasPriceWei: 10n * gwei,
        buyDecimals: 6,
        buyIsEth: false,
        ethUsd: 3000,
        buyUsd: 1,
        gas,
      }),
    ).toBe(42_000000n);
    // And 0.00056 WBTC at $75,000 per bitcoin.
    expect(
      solverGasInBuyToken({
        gasPriceWei: 10n * gwei,
        buyDecimals: 8,
        buyIsEth: false,
        ethUsd: 3000,
        buyUsd: 75_000,
        gas,
      }),
    ).toBe(56_000n);
  });

  it("knows no gas cost without a gas price or a price", () => {
    const base = { buyDecimals: 6, buyIsEth: false, ethUsd: 3000, buyUsd: 1 };
    expect(solverGasInBuyToken({ ...base })).toBeUndefined();
    expect(
      solverGasInBuyToken({ ...base, gasPriceWei: 1n, ethUsd: undefined }),
    ).toBeUndefined();
    expect(
      solverGasInBuyToken({ ...base, gasPriceWei: 1n, buyUsd: 0 }),
    ).toBeUndefined();
  });

  it("starts at the quote less the protocol fee and the solver's gas", () => {
    const quoted = 1_000_000000n;
    expect(marketAuctionStart(quoted, 0)).toBe(quoted);
    expect(marketAuctionStart(quoted, 0, 40_000000n)).toBe(960_000000n);
    // The fee is added to the credit, so the credit is the rest divided by 1 + fee.
    const start = marketAuctionStart(quoted, 15, 40_000000n);
    expect(start).toBe((960_000000n * 10_000n) / 10_015n);
    // A solver paying that credit, its fee (rounded up, as the adapter does) and its gas never
    // pays more than the quote by more than the fee's rounding.
    const fee = (start * 15n + 9_999n) / 10_000n;
    expect(start + fee + 40_000000n).toBeLessThanOrEqual(quoted + 1n);
    expect(marketAuctionStart(quoted, 30, 2n * quoted)).toBe(0n);
    expect(() => marketAuctionStart(quoted, -1)).toThrow(RangeError);
    expect(() => marketAuctionStart(quoted, 1.5)).toThrow(RangeError);
  });
});

describe("minimum order size", () => {
  it("is set per chain, and a fork uses the chain it forks", () => {
    expect(minimumOrderUsd({ chainId: 1 })).toBe(250);
    expect(minimumOrderUsd({ chainId: 8453 })).toBe(10);
    expect(minimumOrderUsd({ chainId: 11155111 })).toBe(1);
    expect(minimumOrderUsd({ chainId: 42161 })).toBe(DEFAULT_MIN_ORDER_USD);
    expect(DEFAULT_MIN_ORDER_USD).toBe(10);
    expect(
      minimumOrderUsd({
        chainId: 31337,
        fork: { chainId: 1, blockNumber: 1, blockHash: "0x" },
      }),
    ).toBe(250);
    expect(minimumOrderUsd({ chainId: 31337 })).toBe(10);
  });

  it("values an order by what it sells, else by what it buys", () => {
    expect(orderUsd({ amount: 2, usd: 3000 }, { amount: 6000, usd: 1 })).toBe(
      6000,
    );
    expect(orderUsd({ amount: 100 }, { amount: 0.03, usd: 3000 })).toBe(90);
    expect(orderUsd({ amount: 100 }, { amount: 0.03 })).toBeUndefined();
    expect(orderUsd({ amount: Number.NaN, usd: 1 }, { amount: 0 })).toBe(
      undefined,
    );
  });

  it("explains an order below the minimum, with the least amount rounded up", () => {
    const text = minimumOrderText(100, 250, "Ethereum", {
      symbol: "WETH",
      usd: 3000,
    });
    expect(text).toBe(
      "The minimum order on Ethereum is $250 (about 0.0834 WETH). Solvers pay gas to fill an order, so smaller ones would not fill.",
    );
    expect(0.0834 * 3000).toBeGreaterThanOrEqual(250);
    expect(
      minimumOrderText(5, 10, "Base", { symbol: "USDC", usd: 1 }),
    ).toContain("$10 (about 10 USDC)");
    expect(minimumOrderText(5, 10, "Base", { symbol: "USDC" })).toBe(
      "The minimum order on Base is $10. Solvers pay gas to fill an order, so smaller ones would not fill.",
    );
    expect(
      minimumOrderText(250, 250, "Ethereum", { symbol: "USDC", usd: 1 }),
    ).toBeUndefined();
    // An order nothing prices is left to the relayer's own check.
    expect(
      minimumOrderText(undefined, 250, "Ethereum", { symbol: "USDC" }),
    ).toBeUndefined();
  });
});

describe("belowMarketPercent", () => {
  it("names a quote 10% or more below the reference prices", () => {
    expect(
      belowMarketPercent({ amount: 1, usd: 1 }, { amount: 0, usd: 3000 }),
    ).toBe(100);
    expect(
      belowMarketPercent({ amount: 100, usd: 1 }, { amount: 0.03, usd: 3000 }),
    ).toBe(10);
  });
  it("says nothing near the market or without prices", () => {
    expect(
      belowMarketPercent(
        { amount: 100, usd: 1 },
        { amount: 0.0331, usd: 3000 },
      ),
    ).toBeUndefined();
    expect(
      belowMarketPercent(
        { amount: 100, usd: 1 },
        { amount: 0, usd: undefined },
      ),
    ).toBeUndefined();
    expect(
      belowMarketPercent({ amount: 0, usd: 1 }, { amount: 0, usd: 3000 }),
    ).toBeUndefined();
  });
});

describe("belowMarketText", () => {
  it("names the shortfall, and says almost nothing when nearly all of it is lost", () => {
    expect(belowMarketText(12)).toContain(
      "about 12% less than the market price",
    );
    expect(belowMarketText(100)).toContain("returns almost nothing");
    expect(belowMarketText(99)).not.toContain("99%");
  });
});
