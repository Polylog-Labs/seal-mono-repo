import { AbiCoder, Interface } from "ethers";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_RELAYER_MARKUP_BPS,
  MEASURED,
  MEASURED_GAS_ALLOWANCE_BPS,
  baseCost,
  calldataKey,
  claimMeasurement,
  claimShare,
  ethereumCost,
  ethereumUsdFeeds,
  formatToken,
  formatUsd,
  gasRows,
  hashBasedMeasurements,
  measurement,
  normalizeGasStationRpc,
  parseRelayerMarkup,
  priceRows,
  readBaseFees,
  readEthereumFees,
  readRelayerMarkup,
  relayedGas,
  relayerFee,
  representativeCalldata,
  rpcCalls,
  weiToTokenUnits,
  type BaseFees,
  type EthereumFees,
} from "./gas-station";

it("distinguishes displayed market prices from an upward-rounded fee", () => {
  expect(formatUsd(1.0001, "price")).toBe("$1.0001");
  expect(formatUsd(1.0001)).toBe("$1.01");
  expect(formatUsd(1316.581, "price")).toBe("$1,316.58");
  expect(formatUsd(0.002)).toBe("< $0.01");
});

const GWEI = 10n ** 9n;
const NOW = 1_800_000_000_000;
const hex = (value: bigint | number) => `0x${BigInt(value).toString(16)}`;
const word = (value: bigint) =>
  AbiCoder.defaultAbiCoder().encode(["uint256"], [value]);
const ORACLE = new Interface([
  "function getL1Fee(bytes) view returns (uint256)",
  "function getOperatorFee(uint256) view returns (uint256)",
]);

/** A JSON-RPC endpoint answering by method; `batch: false` refuses batches as some providers do. */
function endpoint(
  answer: (method: string, params: any[]) => unknown,
  options: { batch?: boolean; status?: number } = {},
) {
  const requests: unknown[] = [];
  const fetcher = (async (_url: string, init: RequestInit) => {
    if (options.status) return new Response("{}", { status: options.status });
    const body = JSON.parse(String(init.body));
    requests.push(body);
    const one = (call: any) => {
      try {
        return {
          jsonrpc: "2.0",
          id: call.id,
          result: answer(call.method, call.params),
        };
      } catch (error) {
        return {
          jsonrpc: "2.0",
          id: call.id,
          error: { code: -32601, message: String(error) },
        };
      }
    };
    if (Array.isArray(body))
      return Response.json(
        options.batch === false
          ? { error: { message: "batch not supported" } }
          : body.map(one),
      );
    return Response.json(one(body));
  }) as typeof fetch;
  return { fetcher, requests };
}
const block = (number: number, age = 6) => ({
  number: hex(number),
  timestamp: hex(Math.floor(NOW / 1000) - age),
});
const mainnet = (overrides: Record<string, (params: any[]) => unknown> = {}) =>
  endpoint((method, params) => {
    if (overrides[method]) return overrides[method](params);
    switch (method) {
      case "eth_chainId":
        return "0x1";
      case "eth_getBlockByNumber":
        return block(23_000_000);
      case "eth_feeHistory":
        // Latest block's base fee, then the next block's.
        return {
          oldestBlock: hex(23_000_000),
          baseFeePerGas: [hex(11n * GWEI), hex(12n * GWEI)],
          reward: [[hex(GWEI / 2n)]],
        };
      case "eth_maxPriorityFeePerGas":
        return hex(GWEI);
    }
    throw new Error(`unexpected ${method}`);
  });

describe("Ethereum cost", () => {
  it("is gas times next block's base fee plus the median tip actually paid", async () => {
    const { fees } = await readEthereumFees("https://rpc.test", {
      fetcher: mainnet().fetcher,
      now: NOW,
    });
    // The node suggests 1 gwei, but recent blocks paid 0.5 gwei: the paid tip wins.
    expect(fees).toEqual({
      block: 23_000_000,
      baseFee: 12n * GWEI,
      priorityFee: GWEI / 2n,
      price: 12n * GWEI + GWEI / 2n,
    });
    expect(ethereumCost(1_000_000, fees)).toBe(125n * 10n ** 14n);
  });
  it("takes the median over recent blocks' tips", async () => {
    const { fetcher } = mainnet({
      eth_feeHistory: () => ({
        baseFeePerGas: [hex(GWEI), hex(GWEI), hex(GWEI), hex(2n * GWEI)],
        reward: [[hex(GWEI / 10n)], [hex(3n * GWEI)], [hex(GWEI / 5n)]],
      }),
    });
    const { fees } = await readEthereumFees("https://rpc.test", {
      fetcher,
      now: NOW,
    });
    expect(fees.priorityFee).toBe(GWEI / 5n);
  });
  it("falls back to eth_maxPriorityFeePerGas only when the history has no rewards", async () => {
    const { fetcher } = mainnet({
      eth_feeHistory: () => ({ baseFeePerGas: [hex(GWEI), hex(12n * GWEI)] }),
    });
    const { fees } = await readEthereumFees("https://rpc.test", {
      fetcher,
      now: NOW,
    });
    expect(fees.priorityFee).toBe(GWEI);
    expect(fees.price).toBe(13n * GWEI);
  });
  it("reads one call at a time from an RPC that refuses batches", async () => {
    const { fetcher, requests } = endpoint(
      (method) =>
        ({
          eth_chainId: "0x1",
          eth_getBlockByNumber: block(5),
          eth_feeHistory: { baseFeePerGas: ["0x1", "0x2"], reward: [["0x1"]] },
          eth_maxPriorityFeePerGas: "0x3",
        })[method],
      { batch: false },
    );
    const { fees } = await readEthereumFees("https://rpc.test", {
      fetcher,
      now: NOW,
    });
    // Base fee 2 plus the paid tip 1 (the node's suggestion of 3 is ignored).
    expect(fees.price).toBe(3n);
    expect(requests.filter((r) => !Array.isArray(r))).toHaveLength(4);
  });
  it("reads Chainlink ETH and USDC prices in on-chain mode, skipping stale feeds", async () => {
    const round = (price: bigint, age: number) =>
      AbiCoder.defaultAbiCoder().encode(
        ["uint80", "int256", "uint256", "uint256", "uint80"],
        [1, price, 0, Math.floor(NOW / 1000) - age, 1],
      );
    const { fetcher } = mainnet({
      eth_call: ([call]) =>
        call.to.toLowerCase() === "0x5f4ec3df9cbd43714fe2740f5e3616155c5b8419"
          ? round(3_000_00000000n, 60)
          : round(1_00000000n, 10 * 86400),
    });
    const { usd } = await readEthereumFees("https://rpc.test", {
      fetcher,
      now: NOW,
      feeds: [
        {
          symbol: "ETH",
          address: "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419",
          decimals: 8,
          maxAgeSeconds: 3960,
        },
        {
          symbol: "USDC",
          address: "0x8fFfFfd4AfB6115b954Bd326cbe7B4BA576818f6",
          decimals: 8,
          maxAgeSeconds: 91080,
        },
      ],
    });
    expect(usd).toEqual({ ETH: 3000 });
  });
  it.each([false, true])(
    "multiplies both weETH legs and requires each to be fresh (stale ETH = %s)",
    async (staleEth) => {
      const feeds = ethereumUsdFeeds(["weETH"]);
      const eth = feeds.find((f) => f.symbol === "ETH")!;
      const calls: string[] = [];
      const { fetcher } = mainnet({
        eth_call: ([{ to }]) => {
          calls.push(to);
          const isEth = to.toLowerCase() === eth.address.toLowerCase();
          return AbiCoder.defaultAbiCoder().encode(
            ["uint80", "int256", "uint256", "uint256", "uint80"],
            [
              1,
              isEth ? 3000_00000000n : 1250000000000000000n,
              0,
              NOW / 1000 - (isEth && staleEth ? eth.maxAgeSeconds + 1 : 60),
              1,
            ],
          );
        },
      });
      const { usd } = await readEthereumFees("https://rpc.test", {
        feeds,
        fetcher,
        now: NOW,
      });
      expect(usd).toEqual(staleEth ? {} : { ETH: 3000, weETH: 3750 });
      expect(new Set(calls).size).toBe(2);
      expect(calls).toHaveLength(2);
    },
  );
});

describe("RPC failures are reported, never priced", () => {
  it.each([
    [
      "an unreachable RPC",
      () =>
        (async () => {
          throw new TypeError("Failed to fetch");
        }) as unknown as typeof fetch,
      /fetch/,
    ],
    [
      "an HTTP error",
      () => endpoint(() => null, { status: 503 }).fetcher,
      /503/,
    ],
    [
      "another chain",
      () => mainnet({ eth_chainId: () => "0xaa36a7" }).fetcher,
      /not Ethereum mainnet/,
    ],
    [
      "a lagging RPC",
      () => mainnet({ eth_getBlockByNumber: () => block(1, 3600) }).fetcher,
      /behind/,
    ],
    [
      "no fee history",
      () =>
        mainnet({
          eth_feeHistory: () => {
            throw new Error("no");
          },
        }).fetcher,
      /fee history/,
    ],
  ])("rejects %s", async (_name, fetcher, message) => {
    await expect(
      readEthereumFees("https://rpc.test", { fetcher: fetcher(), now: NOW }),
    ).rejects.toThrow(message);
  });
  it("rejects a Base read without an L1 data fee", async () => {
    const { fetcher } = endpoint((method, params) => {
      if (method === "eth_chainId") return hex(8453);
      if (method === "eth_getBlockByNumber") return block(30_000_000);
      if (method === "eth_gasPrice") return hex(5_000_000);
      if (
        method === "eth_call" &&
        params[0].data.startsWith(ORACLE.getFunction("getL1Fee")!.selector)
      )
        throw new Error("reverted");
      return word(0n);
    });
    await expect(
      readBaseFees(
        "https://base.test",
        [{ bytes: 100, zero: 10, nonzero: 90 }],
        { fetcher, now: NOW },
      ),
    ).rejects.toThrow(/L1 data fee/);
  });
  it("rejects Ethereum fees from a Base RPC and the other way around", async () => {
    await expect(
      readBaseFees("https://base.test", [], {
        fetcher: mainnet().fetcher,
        now: NOW,
      }),
    ).rejects.toThrow(/not Base/);
  });
});

describe("Base cost", () => {
  it("adds the oracle's L1 data fee and operator fee to L2 execution", async () => {
    const shape = { bytes: 3332, zero: 1500, nonzero: 1832 };
    const { fetcher, requests } = endpoint((method, params) => {
      if (method === "eth_chainId") return hex(8453);
      if (method === "eth_getBlockByNumber") return block(30_000_000);
      if (method === "eth_gasPrice") return hex(6_000_000);
      const data: string = params[0].data;
      expect(params[0].to).toBe("0x420000000000000000000000000000000000000F");
      // getOperatorFee(0) is the constant; getOperatorFee(1e6) adds the linear part.
      if (data.startsWith(ORACLE.getFunction("getOperatorFee")!.selector))
        return word(
          ORACLE.decodeFunctionData("getOperatorFee", data)[0] === 0n
            ? 100n
            : 2_100n,
        );
      expect(data.startsWith(ORACLE.getFunction("getL1Fee")!.selector)).toBe(
        true,
      );
      return word(7_000_000_000n);
    });
    const fees = await readBaseFees("https://base.test", [shape, shape], {
      fetcher,
      now: NOW,
    });
    expect((requests[0] as unknown[]).length).toBe(6); // one L1 fee per distinct shape
    expect(fees.gasPrice).toBe(6_000_000n);
    expect(fees.l1Fees[calldataKey(shape)]).toBe(7_000_000_000n);
    expect(fees.operator).toEqual({ constant: 100n, perMillion: 2_000n });
    const m = { ...measurement("transfer-2"), gas: 1_000_000, calldata: shape };
    expect(baseCost(m, fees)).toBe(
      1_000_000n * 6_000_000n + 7_000_000_000n + 100n + 2_000n,
    );
  });
  it("sends calldata of the measured size with the measured zero bytes", () => {
    const shape = { bytes: 100, zero: 37, nonzero: 63 };
    const bytes = Buffer.from(representativeCalldata(shape).slice(2), "hex");
    expect(bytes.length).toBe(100);
    expect(bytes.filter((b) => b === 0).length).toBe(37);
    expect(representativeCalldata(shape)).toBe(representativeCalldata(shape));
  });
});

describe("relayer fee", () => {
  it("is (gas × price + claim share) × 1.10, rounded up", () => {
    expect(DEFAULT_RELAYER_MARKUP_BPS).toBe(1000);
    const fee = relayerFee(10n ** 16n, 10n ** 15n, 1000);
    expect(fee.totalWei).toBe(121n * 10n ** 14n);
    expect(fee.markupWei).toBe(11n * 10n ** 14n);
    expect(relayerFee(1n, 0n, 1000).totalWei).toBe(2n); // 1.1 wei rounds up
    expect(relayerFee(10n ** 16n, 0n, 500).totalWei).toBe(105n * 10n ** 14n);
  });
  it("charges measured gas 15% higher, rounded up, as the relayer does", () => {
    expect(MEASURED_GAS_ALLOWANCE_BPS).toBe(11_500);
    expect(relayedGas(700_000)).toBe(805_000);
    expect(relayedGas(990_001)).toBe(1_138_502); // 1,138,501.15
    expect(relayedGas(842_765)).toBe(969_180);
  });
  it("shares one eight-note consolidation across the fee notes it claims", () => {
    expect(claimShare(8_000_001n, 8)).toBe(1_000_001n);
    expect(claimShare(8_000_000n, 8)).toBe(1_000_000n);
  });
  it("converts ETH × 1.10 into token units with the token's decimals, rounded up", () => {
    const wei = relayerFee(10n ** 16n, 0n, 1000).totalWei; // 0.011 ETH
    expect(weiToTokenUnits(wei, 2500, 1, 6)).toBe(27_500000n); // 27.50 USDC
    expect(weiToTokenUnits(wei, 2500, 2500, 18)).toBe(wei); // WETH is ETH
    expect(weiToTokenUnits(wei, 2500, 100_000, 8)).toBe(27500n); // 0.000275 WBTC
    // 0.011 ETH at $3,333.33 is 36.66663 USDC: 36.666630 exactly, then one unit up past it.
    expect(weiToTokenUnits(wei, 3333.33, 1, 6)).toBe(36_666630n);
    expect(weiToTokenUnits(wei + 1n, 3333.33, 1, 6)).toBe(36_666631n);
    expect(weiToTokenUnits(1n, 3000, 1, 6)).toBe(1n);
    expect(formatToken(27_500000n, 6, "USDC")).toBe("27.50 USDC");
    expect(formatToken(1_234n, 6, "USDC")).toBe("0.00124 USDC");
  });
  it("uses the more expensive switch direction independently for public and relayed gas", () => {
    const forward = measurement("convert-idle-aave-2");
    const relayed = measurement("convert-idle-aave-2-relayed");
    const alternative = (source: typeof forward, gas: number) => ({
      ...source,
      id: source.id.replace("convert-idle-aave-", "convert-aave-idle-"),
      gas,
    });
    const reverse = alternative(forward, forward.gas + 1);
    const reverseRelayed = alternative(relayed, relayed.gas - 1);
    const data = {
      ...MEASURED,
      measurements: [
        ...MEASURED.measurements.filter(
          (m) => m.id !== reverse.id && m.id !== reverseRelayed.id,
        ),
        reverse,
        reverseRelayed,
      ],
    };
    const row = gasRows(data).find((r) => r.id === "convert")!;
    expect(row.gas).toEqual(reverse);
    expect(row.relay?.gas).toEqual(relayed);
  });
  it("prices every relayable row from its relayed measurement with the allowance, claim share included", () => {
    const ethereum: EthereumFees = {
      block: 1,
      baseFee: 10n * GWEI,
      priorityFee: GWEI,
      price: 11n * GWEI,
    };
    const base: BaseFees = {
      block: 2,
      gasPrice: 5_000_000n,
      l1Fees: Object.fromEntries(
        [
          claimMeasurement(),
          ...gasRows().flatMap((r) => [
            r.gas,
            ...(r.relay ? [r.relay.gas] : []),
          ]),
        ].map((m) => [calldataKey(m.calldata), 1_000_000_000n]),
      ),
      operator: { constant: 0n, perMillion: 0n },
    };
    const rows = priceRows({
      ethereum,
      base,
      ethUsd: 2500,
      token: { symbol: "USDC", decimals: 6, usd: 1 },
      markup: (operation) => (operation === "transfer" ? 500 : 1000),
    });
    const conversion = rows.find((r) => r.row.id === "convert")!;
    const receipt = Math.max(
      measurement("convert-idle-aave-2-relayed").gas,
      measurement("convert-aave-idle-2-relayed").gas,
    );
    expect(conversion.row.gas.gas).toBe(receipt);
    expect(conversion.row.gas.method).toBe("ConvertAdapter.convert");
    expect(conversion.row.relay?.gas.gas).toBe(receipt);
    expect(conversion.relay!.ethereum!.claimWei).toBe(0n);
    const cost =
      BigInt(Math.ceil((receipt * 11_500) / 10_000)) * ethereum.price;
    expect(conversion.relay!.ethereum!.totalWei).toBe(
      (cost * 11_000n + 9_999n) / 10_000n,
    );
    // The relayer charges the claim and the relayed action 15% above their measurements.
    const claimGas = BigInt(relayedGas(claimMeasurement().gas));
    const send = rows.find((r) => r.row.id === "send")!;
    const relayed = BigInt(relayedGas(measurement("transfer-2-relayed").gas));
    const execution = relayed * 11n * GWEI;
    const share =
      (claimGas * 11n * GWEI + BigInt(MEASURED.claimBatch) - 1n) /
      BigInt(MEASURED.claimBatch);
    expect(send.relay!.markupBps).toBe(500);
    expect(send.relay!.ethereum!.claimWei).toBe(share);
    expect(send.relay!.ethereum!.totalWei).toBe(
      ((execution + share) * 10500n + 9999n) / 10000n,
    );
    expect(send.relay!.ethereum!.units).toBe(
      weiToTokenUnits(send.relay!.ethereum!.totalWei, 2500, 1, 6),
    );
    expect(send.ethereum!.wei).toBe(
      BigInt(measurement("transfer-2").gas) * 11n * GWEI,
    );
    // Base: L2 execution plus the L1 data fee, for the action and for its claim share.
    expect(send.relay!.base!.executionWei).toBe(
      relayed * 5_000_000n + 1_000_000_000n,
    );
    expect(send.base!.wei).toBe(
      BigInt(measurement("transfer-2").gas) * 5_000_000n + 1_000_000_000n,
    );
    expect(send.relay!.base!.claimWei).toBe(
      (claimGas * 5_000_000n +
        1_000_000_000n +
        BigInt(MEASURED.claimBatch) -
        1n) /
        BigInt(MEASURED.claimBatch),
    );
    // A token-paid action carries no claim share; a solver-paid one no relayer fee.
    const withdraw = rows.find((r) => r.row.id === "withdraw")!;
    expect(withdraw.relay!.ethereum!.claimWei).toBe(0n);
    expect(rows.find((r) => r.row.id === "swap")).toBeUndefined();
    expect(rows.find((r) => r.row.id === "send")!.ethereum!.usd).toBeCloseTo(
      (Number(measurement("transfer-2").gas) * 11e9 * 2500) / 1e18,
    );
  });
  it("prices nothing without fees and converts nothing without prices", () => {
    const rows = priceRows({
      token: { symbol: "USDC", decimals: 6 },
      markup: () => 1000,
    });
    expect(
      rows.every((r) => !r.ethereum && !r.base && !r.relay?.ethereum),
    ).toBe(true);
    const unpriced = priceRows({
      ethereum: { block: 1, baseFee: GWEI, priorityFee: 0n, price: GWEI },
      token: { symbol: "USDC", decimals: 6 },
      markup: () => 1000,
    });
    const send = unpriced.find((r) => r.row.id === "send")!;
    expect(send.ethereum!.usd).toBeUndefined();
    expect(send.relay!.ethereum!.units).toBeUndefined();
    expect(send.relay!.ethereum!.totalWei > 0n).toBe(true);
  });
});

describe("relayer markup", () => {
  it("reads the relayer's own /relay/info pricing, minimum profit included", () => {
    // The shape seal-intent-service advertises.
    const relayer = parseRelayerMarkup({
      pricing: {
        formula: "…",
        serviceMarkupBps: 1000,
        minimumProfitWei: "10000000000000",
        quoteSeconds: 180,
        gasSource: "measured",
        measuredGasDigest: "ab",
        claimBatch: 8,
        claimGas: 1053741,
        claimGasSource: "measured",
        operations: {
          transfer: {
            serviceMarkupBps: 500,
            gas: 1246559,
            gasSource: "measured",
            claimShare: true,
          },
        },
      },
    });
    expect(relayer.advertised).toBe(true);
    expect(relayer.markup("transfer")).toBe(500);
    expect(relayer.markup("withdraw")).toBe(1000);
    expect(relayer.minimumProfitWei).toBe(10n ** 13n);
    const fee = relayerFee(1000n, 0n, 1000, relayer.minimumProfitWei);
    expect(fee.markupWei).toBe(100n);
    expect(fee.floorWei).toBe(10n ** 13n);
    expect(fee.totalWei).toBe(1100n + 10n ** 13n);
    expect(
      parseRelayerMarkup({ pricing: { serviceMarkupBps: 1000 } })
        .minimumProfitWei,
    ).toBe(0n);
  });
  it("reads a global markup and per-operation overrides from /relay/info pricing", () => {
    const relayer = parseRelayerMarkup({
      pricing: {
        serviceMarkupBps: 500,
        operations: { rfq: { serviceMarkupBps: 250 }, withdraw: 800 },
      },
    });
    expect(relayer.advertised).toBe(true);
    expect(relayer.markup("transfer")).toBe(500);
    expect(relayer.markup("rfq")).toBe(250);
    expect(relayer.markup("withdraw")).toBe(800);
    expect(
      parseRelayerMarkup({ pricing: { direct: { markupBps: 300 } } }).markup(
        "direct",
      ),
    ).toBe(300);
  });
  it("assumes 10% when the relayer does not advertise one or cannot be reached", async () => {
    for (const info of [
      undefined,
      {},
      { pricing: {} },
      { pricing: { serviceMarkupBps: -1 } },
      { pricing: { serviceMarkupBps: 20000 } },
    ]) {
      const relayer = parseRelayerMarkup(info);
      expect(relayer.advertised).toBe(false);
      expect(relayer.markup("transfer")).toBe(1000);
    }
    const down = (async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;
    expect(
      (await readRelayerMarkup("https://relayer.test", down)).advertised,
    ).toBe(false);
    expect((await readRelayerMarkup(undefined)).advertised).toBe(false);
    const five = (async () =>
      Response.json({
        pricing: { serviceMarkupBps: 500 },
      })) as unknown as typeof fetch;
    expect(
      (await readRelayerMarkup("https://relayer.test", five)).markup("direct"),
    ).toBe(500);
  });
});

describe("measured gas", () => {
  it("has every row the page shows, from real receipts", () => {
    for (const row of gasRows()) {
      expect(row.gas.gas).toBeGreaterThan(21_000);
      expect(row.gas.calldata.bytes).toBe(
        row.gas.calldata.zero + row.gas.calldata.nonzero,
      );
      if (row.relay) expect(row.relay.gas.relayed).toBe(true);
    }
    expect(claimMeasurement().notes).toBe(MEASURED.claimBatch);
  });
  it("accepts HTTPS and loopback RPCs only", () => {
    expect(normalizeGasStationRpc(" https://base.example/rpc ")).toBe(
      "https://base.example/rpc",
    );
    expect(normalizeGasStationRpc("http://127.0.0.1:8545")).toBe(
      "http://127.0.0.1:8545/",
    );
    for (const bad of [
      "http://base.example",
      "https://user:pass@base.example",
      "https://base.example/#x",
      "base",
    ])
      expect(() => normalizeGasStationRpc(bad)).toThrow();
  });
  it("batches at most twenty calls per request", async () => {
    const { fetcher, requests } = endpoint(() => "0x1");
    const results = await rpcCalls(
      "https://rpc.test",
      Array.from({ length: 45 }, () => ({ method: "eth_chainId", params: [] })),
      fetcher,
    );
    expect(results).toHaveLength(45);
    expect(requests.map((r) => (r as unknown[]).length)).toEqual([20, 20, 5]);
  });
});

describe("the hash-based pool's gas", () => {
  const data = hashBasedMeasurements();
  it("prices every proof action with the measured SealPool transaction", () => {
    const rows = gasRows(data);
    expect(rows.map((row) => row.id)).toEqual([
      "deposit-idle",
      "send",
      "claim",
      "withdraw",
      "convert",
      "combine",
    ]);
    const send = rows.find((row) => row.id === "send")!;
    expect(send.gas.method).toBe("SealPool.transact");
    expect(send.gas.gas).toBeGreaterThan(4_000_000);
    expect(send.relay?.gas.id).toBe("transfer-2-relayed");
    // No sponsored deposit was measured, so the deposit row has no relayed column.
    expect(
      rows.find((row) => row.id === "deposit-idle")!.relay,
    ).toBeUndefined();
    expect(claimMeasurement(data).method).toBe("SealPool.consolidate");
  });
});
