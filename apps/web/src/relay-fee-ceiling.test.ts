import { expect, it, vi } from "vitest";
import { Interface, JsonRpcProvider, ZeroAddress, toQuantity } from "ethers";
import { isBatchTier } from "@seal-pool/sdk/stark";
import { assets, nativeUsd } from "../../../config/relay-oracles.ethereum.json";
import receipts from "../../../config/measured-gas.json";
import mixed from "../../../docs/operations/evidence/ethereum-mixed-batches-fork.json";
import {
  checkMainnetFee,
  checkMainnetRfqFee,
  feeCeilingWei,
  feeTokenCeiling,
} from "./relay-fee-ceiling";
import { accountRpc, latestBlock, type MinedBlock } from "./rpc";
import type { Config } from "./types";

vi.mock("./rpc", () => ({
  accountRpc: vi.fn(),
  latestBlock: vi.fn(async () => ({
    number: 33,
    timestamp: 100_000,
    baseFeePerGas: 8n,
  })),
}));
const id = "0x" + "0".repeat(64);
const pool = "0x" + "1".repeat(40);
const config = {
  chainId: 1,
  sealPool: {
    pool,
    positions: [{ id, token: ZeroAddress, mode: "idle", decimals: 18 }],
  },
} as unknown as Config;

const feeHistory = (tip = 1n) => ({
  reward: Array.from({ length: 10 }, () => [toQuantity(tip)]),
  gasUsedRatio: Array(10).fill(0.5),
});

it("checks a sponsored USDC deposit against paid Ethereum tips when the node suggests ten wei", async () => {
  // Ethereum block 26,751,152. The quote used the paid median of 0.1 gwei.
  const block = {
    number: 26_751_152,
    timestamp: 100_000,
    baseFeePerGas: 233_140_144n,
  } as MinedBlock;
  const token = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
  const position = {
    id: toQuantity(BigInt(token) + (1n << 160n)),
    mode: "aave" as const,
    symbol: "USDC",
    token,
    decimals: 6,
  };
  const usdc = {
    ...config,
    sealPool: { ...config.sealPool!, positions: [position] },
  };
  const feed = new Interface([
    "function latestRoundData() view returns(uint80,int256,uint256,uint256,uint80)",
  ]);
  const send = vi.fn(async () => feeHistory(100_000_000n));
  vi.mocked(accountRpc).mockReturnValue({
    send,
    getFeeData: async () => ({ maxPriorityFeePerGas: 10n }),
    call: async ({ to, blockTag }: { to: string; blockTag: number }) => {
      expect(blockTag).toBe(block.number);
      const price =
        to.toLowerCase() === nativeUsd.address.toLowerCase() ? 1625n : 1n;
      return feed.encodeFunctionResult("latestRoundData", [
        7n,
        price * 10n ** 8n,
        block.timestamp,
        block.timestamp,
        7n,
      ]);
    },
  } as never);
  const quote = { expected: 448_154n, maximum: 753_260n };
  await checkMainnetFee(usdc, "deposit", position.id, quote, false, {
    head: block,
  });
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith("eth_feeHistory", [
    "0xa",
    toQuantity(block.number),
    [50],
  ]);
});

it("keeps the conversion ceiling at six million gas plus the wallet markup", () => {
  expect(feeCeilingWei("convert", 10n)).toBe(78_000_000n);
  expect(
    feeCeilingWei("convert", 10n, true) - feeCeilingWei("convert", 10n),
  ).toBe(feeCeilingWei("withdraw", 10n, true) - feeCeilingWei("withdraw", 10n));
});

it("enforces an exact native ceiling for a background claim, independent of its payment value", async () => {
  vi.mocked(accountRpc).mockReturnValue({
    send: async () => feeHistory(),
  } as never);
  const cap = feeCeilingWei("transfer", 10n) + 1n;
  await checkMainnetFee(config, "transfer", id, cap);
  await expect(
    checkMainnetFee(config, "transfer", id, cap + 1n),
  ).rejects.toThrow(/exceeds/);
  expect(feeCeilingWei("transfer", 10n, true)).toBeGreaterThan(cap);
});

it("converts Aave fee notes at the pinned block and checks payout fees in underlying units", async () => {
  const iface = new Interface([
    "function previewDeposit(address,uint256,uint256) view returns(uint256)",
  ]);
  const call = vi.fn(async (tx: { data: string; blockTag: number }) => {
    expect(tx.blockTag).toBe(33);
    const [token, mode, amount] = iface.decodeFunctionData(
      "previewDeposit",
      tx.data,
    );
    expect(token).toBe(ZeroAddress);
    expect(mode).toBe(1n);
    return iface.encodeFunctionResult("previewDeposit", [amount * 3n]);
  });
  vi.mocked(accountRpc).mockReturnValue({
    call,
    send: async () => feeHistory(),
  } as never);
  const aaveId = "0x" + (1n << 160n).toString(16).padStart(64, "0");
  const aave = {
    ...config,
    sealPool: {
      ...config.sealPool!,
      positions: config.sealPool!.positions.map((p) => ({
        ...p,
        id: aaveId,
        mode: "aave" as const,
      })),
    },
  };
  await checkMainnetFee(
    aave,
    "transfer",
    aaveId,
    feeCeilingWei("transfer", 10n) * 3n + 1n,
  );
  await expect(
    checkMainnetFee(
      aave,
      "transfer",
      aaveId,
      feeCeilingWei("transfer", 10n) * 3n + 2n,
    ),
  ).rejects.toThrow(/exceeds/);
  for (const operation of ["withdraw", "convert"] as const) {
    const cap = feeCeilingWei(operation, 10n);
    await checkMainnetFee(aave, operation, aaveId, cap);
    await expect(
      checkMainnetFee(aave, operation, aaveId, cap + 1n),
    ).rejects.toThrow(/exceeds/);
  }
  const expected = feeCeilingWei("deposit", 10n);
  await checkMainnetFee(aave, "deposit", aaveId, {
    expected,
    maximum: expected,
  });
  expect(call).toHaveBeenCalledTimes(2);
});

it("checks the sponsored deposit quote and the signed cap independently with one gas read", async () => {
  const gas = vi.fn(async () => feeHistory());
  vi.mocked(accountRpc).mockReturnValue({ send: gas } as never);
  // At a base fee of 8 the next block costs at most 9. The service budgets
  // 800,000 gas and can sign at 18 plus the same one-wei tip.
  const expected = (800_000n * 10n * 13n) / 10n;
  const maximum = (800_000n * 19n * 13n) / 10n;
  await checkMainnetFee(config, "deposit", id, { expected, maximum });
  expect(gas).toHaveBeenCalledTimes(1);
  await expect(checkMainnetFee(config, "deposit", id, maximum)).rejects.toThrow(
    /Missing deposit/,
  );
  await expect(
    checkMainnetFee(config, "deposit", id, {
      expected: expected + 1n,
      maximum,
    }),
  ).rejects.toThrow(/exceeds/);
  await expect(
    checkMainnetFee(config, "deposit", id, {
      expected,
      maximum: maximum + 1n,
    }),
  ).rejects.toThrow(/exceeds/);
});

it("covers the actual per-position gas quotes from all 28 mixed fork withdrawals", () => {
  expect(mixed.batches.map((batch) => batch.tier)).toEqual([4, 8, 16]);
  for (const { tier, actions } of mixed.batches) {
    if (!isBatchTier(tier)) throw new Error("Unknown receipt tier");
    expect(actions).toHaveLength(tier);
    for (const { mode, symbol, quotedGas } of actions) {
      // Only the native/token distinction affects the payout allowance.
      const token = symbol === "ETH" ? ZeroAddress : pool;
      const cap = feeCeilingWei("withdraw", 10_000n, false, {
        tier,
        token,
        mode,
      });
      expect(cap).toBeGreaterThanOrEqual(BigInt(quotedGas) * 13_000n);
    }
  }
});

it("bounds each batch tier and wait at its own per-slot cost with one gas read", async () => {
  const gas = vi.fn(async () => feeHistory());
  vi.mocked(accountRpc).mockReturnValue({ send: gas } as never);
  // The cohort benchmarks are fixed. The commitment receipt changes when a
  // release is remeasured. Compute the exact boundary independently of the app.
  const root = receipts.measurements.find((row) => row.id === "commit-root");
  if (!root || root.gas <= 0) throw new Error("Missing root measurement");
  const measured = [
    [4, 16_269_321n],
    [8, 17_260_801n],
    [16, 19_608_000n],
  ] as const;
  const quotes = measured.map(([tier, routeGas]) => {
    const common = ((routeGas + BigInt(root.gas)) * 12n + 9n) / 10n;
    const slot = (common + BigInt(tier) - 1n) / BigInt(tier);
    const cap = (slot * 12n * 130n + 99n) / 100n;
    return { tier, fee: String(cap) };
  });
  await checkMainnetFee(config, "withdraw", id, quotes);
  expect(gas).toHaveBeenCalledTimes(1);
  for (const quote of quotes) {
    await expect(
      checkMainnetFee(config, "withdraw", id, [
        { ...quote, fee: String(BigInt(quote.fee) + 1n) },
        ...quotes,
      ]),
    ).rejects.toThrow(/exceeds/);
  }
});

it("charges token and reserve payout allowances only to the withdrawing slot", () => {
  const idle = { tier: 16 as const, token: ZeroAddress, mode: "idle" };
  const token = { ...idle, token: pool };
  const reserve = { ...token, mode: "aave" };
  const nativeGas = feeCeilingWei("withdraw", 10n, false, idle);
  expect(feeCeilingWei("withdraw", 10n, false, token) - nativeGas).toBe(
    200_000n * 13n,
  );
  expect(feeCeilingWei("withdraw", 10n, false, reserve) - nativeGas).toBe(
    500_000n * 13n,
  );
  expect(feeCeilingWei("transfer", 10n, false, reserve)).toBe(
    feeCeilingWei("transfer", 10n, false, idle),
  );
  expect(feeCeilingWei("transfer", 10n, true, reserve)).toBeGreaterThan(
    feeCeilingWei("transfer", 10n, false, reserve),
  );
});

it("rounds a token ceiling in smallest units and rejects a missing price", () => {
  expect(feeTokenCeiling(10n ** 15n, 6, 2000n, 1n)).toBe(2_000_000n);
  expect(feeTokenCeiling(1n, 6, 2000n, 1n)).toBe(1n);
  expect(() => feeTokenCeiling(1n, 6, 2000n, 0n)).toThrow();
});

it.each([6, 8, 18])(
  "uses the smallest amount covering the fee at %i decimals",
  (decimals) => {
    const eth = 234_567_890_123n;
    for (const token of [100_000_000n, eth, 9_345_678_901_234n]) {
      for (const wei of [0n, 1n, 2n ** 53n + 1n, 10n ** 18n]) {
        const units = feeTokenCeiling(wei, decimals, eth, token);
        const cost = wei * eth * 10n ** BigInt(decimals);
        const unit = token * 10n ** 18n;
        expect(units * unit).toBeGreaterThanOrEqual(cost);
        expect((units - 1n) * unit).toBeLessThan(cost);
      }
    }
  },
);

it("requires a fresh round for both sides of a USDC withdrawal quote", async () => {
  const ethFeed = "0x5f4ec3df9cbd43714fe2740f5e3616155c5b8419";
  const token = "0xA0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
  const position = {
    id: "0x" + token.slice(2).padStart(64, "0"),
    symbol: "USDC",
    token,
    mode: "idle" as const,
    decimals: 6,
  };
  const usdc = {
    ...config,
    sealPool: { ...config.sealPool!, positions: [position] },
  };
  const iface = new Interface([
    "function latestRoundData() view returns(uint80,int256,uint256,uint256,uint80)",
  ]);
  let ethAge = 3960;
  let usdcAge = 91_080;
  const call = async (tx: { to: string; blockTag: number }) => {
    expect(tx.blockTag).toBe(33);
    const native = tx.to.toLowerCase() === ethFeed;
    const updated = 100_000 - (native ? ethAge : usdcAge);
    return iface.encodeFunctionResult("latestRoundData", [
      7n,
      (native ? 2000n : 1n) * 10n ** 8n,
      updated,
      updated,
      7n,
    ]);
  };
  vi.mocked(accountRpc).mockReturnValue({
    call,
    send: async () => feeHistory(),
  } as never);
  await checkMainnetFee(usdc, "withdraw", position.id, 1n);
  ethAge++;
  await expect(
    checkMainnetFee(usdc, "withdraw", position.id, 1n),
  ).rejects.toThrow(/fresh/);
  ethAge = 0;
  usdcAge++;
  await expect(
    checkMainnetFee(usdc, "withdraw", position.id, 1n),
  ).rejects.toThrow(/fresh/);
});

it("prices a WBTC withdrawal through both feeds at the same block", async () => {
  const token = "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599";
  const position = {
    id: "0x" + token.slice(2).padStart(64, "0"),
    symbol: "WBTC",
    token,
    mode: "idle" as const,
    decimals: 8,
  };
  const wallet = {
    ...config,
    sealPool: { ...config.sealPool!, positions: [position] },
  };
  const [pair, usd] = assets[token].usd;
  const ethUsd = 234_567_890_123n;
  const wbtcBtc = 99_987_651n;
  const btcUsd = 9_345_678_901_234n;
  const answers = new Map([
    [nativeUsd.address.toLowerCase(), ethUsd],
    [pair.address.toLowerCase(), wbtcBtc],
    [usd.address.toLowerCase(), btcUsd],
  ]);
  const iface = new Interface([
    "function latestRoundData() view returns(uint80,int256,uint256,uint256,uint80)",
  ]);
  const tip = 1_000_000_000n;
  vi.mocked(accountRpc).mockReturnValue({
    send: async () => feeHistory(tip),
    call: async ({ to, blockTag }: { to: string; blockTag: number }) => {
      expect(blockTag).toBe(33);
      const answer = answers.get(to.toLowerCase());
      expect(answer).toBeDefined();
      return iface.encodeFunctionResult("latestRoundData", [
        7n,
        answer,
        100_000,
        100_000,
        7n,
      ]);
    },
  } as never);
  // Each raw round has eight decimals. Convert to satoshis with a single final rounding.
  const nextBase = 9n; // The mocked block has an 8 wei base fee.
  const wei = feeCeilingWei("withdraw", nextBase + tip);
  const cost = wei * ethUsd * 10n ** 16n;
  const unit = 10n ** 18n * wbtcBtc * btcUsd;
  const limit = (cost + unit - 1n) / unit;
  await checkMainnetFee(wallet, "withdraw", position.id, limit);
  await expect(
    checkMainnetFee(wallet, "withdraw", position.id, limit + 1n),
  ).rejects.toThrow(/exceeds/);
});

it("requires a disclosed mainnet maker charge and checks its upper bound", async () => {
  vi.mocked(accountRpc).mockReturnValue({
    send: async () => feeHistory(),
  } as never);
  await expect(checkMainnetRfqFee(config, id)).rejects.toThrow(/disclose/);
  await checkMainnetRfqFee(config, id, "0");
  const limit = feeCeilingWei("rfq", 10n);
  await checkMainnetRfqFee(config, id, String(limit));
  await expect(
    checkMainnetRfqFee(config, id, String(limit + 1n)),
  ).rejects.toThrow(/exceeds/);
});

it.each(["direct", "batch"] as const)(
  "checks the %s fee again when a fresh note needs an inline commit",
  async (route) => {
    const { fundsRelay, batchRelay } = await import("./seal-wallet");
    const batch = route === "batch";
    const operation = batch ? "withdraw" : "transfer";
    const relayer = "0x" + "2".repeat(40);
    const submissionKey = "3".repeat(64);
    const setup = {
      ...config,
      relayerUrl: "https://relay.example",
      relayerSubmissionKey: submissionKey,
    };
    const info = {
      stack: "hash-based",
      chainId: "1",
      pool,
      relayer,
      operations: [operation],
      submissionKey,
    };
    const tier = 16;
    const cap = batch
      ? feeCeilingWei("withdraw", 12n, true, {
          tier,
          token: ZeroAddress,
          mode: "idle",
        })
      : feeCeilingWei("transfer", 10n, true) + 1n;
    const gas = vi.fn(async () => feeHistory());
    vi.mocked(accountRpc).mockReturnValue({ send: gas } as never);
    let refreshed = cap;
    let replacementDeadline: number | undefined;
    // Only the HTTP responses are fixtures. Use the SDK's actual quote and
    // requote paths, including the reduced wait for a new batch root.
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url.endsWith("/relay/info")) return Response.json(info);
      expect(url).toMatch(/\/relay\/quote$/);
      const request = JSON.parse(String(init?.body));
      const newRoot = !!request.newRoot;
      const window = newRoot ? 3600 : 14400;
      const quote = {
        ...info,
        id: (newRoot ? "4" : "5").repeat(64),
        operation,
        feePosition: id,
        fee: String(newRoot ? refreshed : 1n),
        ...(batch ? { tier } : { feeNote: { pre: id } }),
        newRoot,
        deadline: String(
          newRoot && replacementDeadline !== undefined
            ? replacementDeadline
            : 100_000 + (batch ? window : 300),
        ),
        route,
        transport: "private-queue",
        sizeClass: batch ? 196608 : 98304,
      };
      return Response.json(batch ? { quotes: [{ quote, window }] } : quote);
    });
    try {
      const initial = batch
        ? (await batchRelay(setup, "withdraw", id, 100_000n, {
            tier,
            window: 14400,
            route: { tiers: [tier], windows: [3600, 14400], defaultTier: tier },
          }))!.relay
        : await fundsRelay(setup, "transfer", id, 100_000n);
      vi.mocked(latestBlock).mockClear();
      const accepted = await initial.requote!(true);
      expect(latestBlock).toHaveBeenCalledTimes(1);
      expect(accepted.publicFee ?? accepted.fee?.shares).toBe(cap);
      if (batch) expect(accepted.timeoutSeconds).toBe(3600);
      refreshed++;
      await expect(initial.requote!(true)).rejects.toThrow(/exceeds/);
      expect(gas).toHaveBeenCalledTimes(3);
      refreshed = -1n;
      await expect(initial.requote!(true)).rejects.toThrow(/invalid/);
      refreshed = 0n;
      replacementDeadline = 100_000;
      await expect(initial.requote!(true)).rejects.toThrow(/expired/);
      replacementDeadline = 100_000 + (batch ? 3600 : 600) + 360;
      expect((await initial.requote!(true)).deadline).toBe(
        BigInt(replacementDeadline),
      );
      replacementDeadline++;
      await expect(initial.requote!(true)).rejects.toThrow(/invalid/);
      if (batch) {
        // A cached route must still match the current submission key.
        await expect(
          batchRelay(
            { ...setup, relayerSubmissionKey: "6".repeat(64) },
            "withdraw",
            id,
            100_000n,
            {
              tier,
              window: 14400,
              route: {
                tiers: [tier],
                windows: [3600, 14400],
                defaultTier: tier,
              },
            },
          ),
        ).rejects.toThrow(/configuration changed/);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

it("requires both deposit amounts in order and a tier for each batch charge", async () => {
  await expect(
    checkMainnetFee(config, "deposit", id, { expected: 0n, maximum: 1n }),
  ).rejects.toThrow(/Invalid deposit fee/);
  await expect(
    checkMainnetFee(config, "deposit", id, { expected: 2n, maximum: 1n }),
  ).rejects.toThrow(/Invalid deposit fee/);
  await expect(
    checkMainnetFee(config, "transfer", id, [{ fee: "1" }]),
  ).rejects.toThrow(/Unsupported batch fee tier/);
  expect(() =>
    feeCeilingWei("convert", 1n, false, {
      tier: 4,
      mode: "idle",
      token: ZeroAddress,
    }),
  ).toThrow(/Unsupported batch/);
});

it("requires a priority fee and a configured feed before approving a token charge", async ({
  onTestFinished,
}) => {
  const rpc = new JsonRpcProvider("http://127.0.0.1:1", 1, {
    staticNetwork: true,
  });
  onTestFinished(() => rpc.destroy());
  vi.mocked(accountRpc).mockReturnValue(rpc);
  const read = vi
    .spyOn(rpc, "send")
    .mockResolvedValueOnce({ reward: [["0x1"]], gasUsedRatio: [] })
    .mockResolvedValue(feeHistory());
  await expect(checkMainnetFee(config, "withdraw", id, 1n)).rejects.toThrow(
    /verify the Ethereum gas price/,
  );
  const deployment = config.sealPool!;
  const other = {
    ...config,
    sealPool: {
      ...deployment,
      positions: [
        { ...deployment.positions[0], token: "0x" + "23".repeat(20) },
      ],
    },
  };
  await expect(checkMainnetFee(other, "withdraw", id, 1n)).rejects.toThrow(
    /no fee price feed/,
  );
  expect(read).toHaveBeenCalledTimes(2);
});
