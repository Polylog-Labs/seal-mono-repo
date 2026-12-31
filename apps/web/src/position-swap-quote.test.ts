import { describe, expect, it } from "vitest";
import {
  Interface,
  ZeroAddress,
  getAddress,
  type ContractRunner,
} from "ethers";
import type { Config } from "./types";
import sepolia from "../../../config/sepolia/relayer-pins.json" with { type: "json" };
import {
  belowMarketPercent,
  belowMarketText,
  SEPOLIA_FEE_TIERS,
  INTENT_FILL_GAS,
  fillGasPrice,
  marketAuctionStart,
  quoteBestOutput,
  solverGasInBuyToken,
  swapQuoter,
} from "./position-swap-quote";

const quoterAbi = new Interface([
  "function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96)) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)",
]);
const ETHEREUM_QUOTER_V2 = "0x61fFE014bA17989E743c5F6cB21bF9697530B21e";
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
      fees: [100, 500, 3000, 10000],
      via: [WETH, USDC],
      wrappedNative: WETH,
    });
    expect(
      swapQuoter(
        config({
          chainId: 31337,
          fork: { chainId: 1, blockNumber: 1, blockHash: "0x" },
        }),
      ),
    ).toEqual(mainnet);
  });

  it("quotes 2 USDC into ETH through Base WETH on Base and its forks", async () => {
    const quoter = "0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a";
    const wrapped = "0x4200000000000000000000000000000000000006";
    const usdc = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
    const base = swapQuoter(config({ chainId: 8453 }));
    expect(base).toEqual({
      address: quoter,
      fees: [100, 500, 3000, 10000],
      via: [wrapped, usdc],
      wrappedNative: wrapped,
    });
    expect(
      swapQuoter(
        config({
          chainId: 31338,
          fork: { chainId: 8453, blockNumber: 1, blockHash: "0x" },
        }),
      ),
    ).toEqual(base);
    const { runner, calls } = mockQuoter(
      {},
      {
        [`${usdc}>${wrapped}:500`]: () => 1_200_000_000_000_000n,
      },
    );
    expect(
      await quoteBestOutput(runner, base!, usdc, ZeroAddress, 2_000_000n),
    ).toEqual({ amountOut: 1_200_000_000_000_000n, fee: 500 });
    expect(calls).toHaveLength(4);
    expect(
      calls.every((c) => c.to === quoter && c.amountIn === 2_000_000n),
    ).toBe(true);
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
      via: WETH,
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
  it("prices Base fills with the next base fee and the same paid tip and margin as the solver", async () => {
    const rpc = {
      async send(method: string, params: unknown[]) {
        expect(method).toBe("eth_feeHistory");
        expect(params).toEqual(["0xa", "latest", [50]]);
        return {
          baseFeePerGas: [...Array(10).fill("0x4c0000"), "0x4c4b40"],
          reward: [0, 0, 0, 0, 1, 1, 1, 1, 2, 2].map((n) => [
            "0x" + (n * 1_000_000).toString(16),
          ]),
          gasUsedRatio: [0, 0, ...Array(8).fill(0.5)],
        };
      },
    };
    const gasPriceWei = await fillGasPrice(rpc, 8453);
    expect(gasPriceWei).toBe(6_000_000n);
    expect(
      solverGasInBuyToken({
        gasPriceWei,
        chainId: 8453,
        buyDecimals: 18,
        buyIsEth: true,
        dataFees: 1n,
      }),
    ).toBe(41_250_000_000_002n);
  });

  it("includes the Ethereum tip even when eth_gasPrice omits it", async () => {
    const rpc = {
      async send(method: string) {
        if (method === "eth_feeHistory")
          return {
            baseFeePerGas: Array(11).fill("0xf4240"),
            gasUsedRatio: Array(10).fill(0),
            reward: Array(10).fill(["0x0"]),
          };
        if (method === "eth_maxPriorityFeePerGas") return "0x3b9aca00";
        return "0xf4240";
      },
    };
    const gasPriceWei = await fillGasPrice(rpc, 1);
    expect(gasPriceWei).toBe(1_001_000_000n);
    expect(
      solverGasInBuyToken({
        chainId: 1,
        gasPriceWei,
        buyDecimals: 6,
        buyIsEth: false,
        ethUsd: 1600,
        buyUsd: 1,
      }),
    ).toBe(11_011_000n);
  });

  it("can still quote through nodes without a recent fee history", async () => {
    const methods: string[] = [];
    const rpc = {
      async send(method: string) {
        methods.push(method);
        if (method === "eth_feeHistory") throw new Error("unsupported");
        return "0x5b8d80";
      },
    };
    expect(await fillGasPrice(rpc, 8453)).toBe(6_000_000n);
    expect(await fillGasPrice(rpc, 1)).toBe(6_000_000n);
    expect(await fillGasPrice(rpc, 11155111)).toBe(6_000_000n);
    expect(methods).toEqual([
      "eth_feeHistory",
      "eth_gasPrice",
      "eth_feeHistory",
      "eth_gasPrice",
      "eth_gasPrice",
    ]);
  });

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
