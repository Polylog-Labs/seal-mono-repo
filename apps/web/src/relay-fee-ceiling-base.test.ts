// The wallet's own limit on Base relayer fees: the Ethereum structure plus each transaction's L1
// data and operator fees from Base's gas price oracle, at the tip recent blocks paid.
import { expect, it, vi } from "vitest";
import { Interface, ZeroAddress, toQuantity } from "ethers";
import base from "../../../config/relay-oracles.base.json";
import measured from "../../../config/measured-gas.json";
import paper from "../../../config/whitepaper-gas.json";
import {
  checkMainnetFee,
  checkMainnetRfqFee,
  feeTokenCeiling,
} from "./relay-fee-ceiling";
import { accountRpc, type MinedBlock } from "./rpc";
import type { Config } from "./types";

// Base on 2026-12-25: the base fee at its 0.005 gwei floor.
vi.mock("./rpc", () => ({
  accountRpc: vi.fn(),
  latestBlock: vi.fn(async () => ({
    number: 33,
    timestamp: 100_000,
    baseFeePerGas: 5_000_000n,
  })),
}));
const id = "0x" + "0".repeat(64);
const pool = "0x" + "1".repeat(40);
const config = {
  chainId: 8453,
  sealPool: {
    pool,
    positions: [{ id, token: ZeroAddress, mode: "idle", decimals: 18 }],
  },
} as unknown as Config;

const roundUp = (value: bigint, by: bigint) => (value + by - 1n) / by;
/** The wallet's markup allowance, 30%, rounded up. */
const marked = (wei: bigint) => roundUp(wei * 13_000n, 10_000n);
const gasOf = (row: string) =>
  BigInt(measured.measurements.find((m) => m.id === row)!.gas);
/** The next block at most an eighth above this one's 0.005 gwei. */
const nextBase = 5_625_000n;
/** Base's oracle returned 560,589,168,136 wei for 98,304 unsigned bytes on 2026-12-25. */
const PER_BYTE = 5_702_609n;
const RELAY_BYTES = 131_072n;

const oracle = new Interface([
  "function getL1FeeUpperBound(uint256) view returns (uint256)",
  "function getOperatorFee(uint256) view returns (uint256)",
]);
const feed = new Interface([
  "function latestRoundData() view returns(uint80,int256,uint256,uint256,uint80)",
]);

/**
 * A Base node: `tips` each block's median reward, `used` its gas used ratio (`reward` and
 * `gasUsedRatio` replace the history's fields as given), L1 data at `perByte`, `operator(gas)`.
 */
function baseNode({
  tips = Array.from({ length: 10 }, () => 2_460_000n),
  used,
  history,
  suggested = 1_000_000n,
  perByte = PER_BYTE,
  operator = () => 0n,
  prices = {},
}: {
  tips?: bigint[];
  used?: number[];
  history?: Record<string, unknown>;
  suggested?: unknown;
  perByte?: bigint;
  operator?: (gas: bigint) => bigint;
  prices?: Record<string, bigint>;
} = {}) {
  const reads: string[] = [];
  const node = {
    send: vi.fn(async (method: string, params: unknown[]) => {
      if (method === "eth_feeHistory") {
        expect(params).toEqual([toQuantity(10), toQuantity(33), [50]]);
        return {
          oldestBlock: toQuantity(24),
          reward: tips.map((tip) => [toQuantity(tip)]),
          gasUsedRatio: used ?? tips.map(() => 0.5),
          baseFeePerGas: Array.from({ length: tips.length + 1 }, () =>
            toQuantity(5_000_000n),
          ),
          ...history,
        };
      }
      if (method === "eth_maxPriorityFeePerGas") return suggested;
      throw new Error(`unexpected ${method}`);
    }),
    call: vi.fn(
      async ({ to, data, blockTag }: { to: string; data: string; blockTag: number }) => {
        expect(blockTag).toBe(33);
        if (to.toLowerCase() === base.networkFees.gasPriceOracle.toLowerCase()) {
          const read = oracle.parseTransaction({ data })!;
          const value = read.args[0] as bigint;
          reads.push(`${read.name}:${value}`);
          return oracle.encodeFunctionResult(read.name, [
            read.name === "getL1FeeUpperBound" ? value * perByte : operator(value),
          ]);
        }
        const answer = prices[to.toLowerCase()];
        expect(answer).toBeDefined();
        return feed.encodeFunctionResult("latestRoundData", [7n, answer, 100_000, 100_000, 7n]);
      },
    ),
    getFeeData: vi.fn(async () => {
      throw new Error("Base's tip comes from the fee history");
    }),
  };
  vi.mocked(accountRpc).mockReturnValue(node as never);
  return { node, reads };
}

/** The wallet's limit on a direct withdrawal (5.5M gas, one transaction of 131,072 bytes). */
const withdrawal = (tip: bigint, operator = 0n) =>
  marked(5_500_000n * (nextBase + tip) + RELAY_BYTES * PER_BYTE + operator);

const pricingBlock = {
  number: 33,
  timestamp: 100_000,
  hash: "0x" + "ab".repeat(32),
  baseFeePerGas: 5_000_000n,
} as MinedBlock;

it("checks a Base withdrawal at its recent canonical quote block after the tip sample moves on", async () => {
  const { node } = baseNode({ tips: Array(10).fill(8_000_000n) });
  const getBlock = vi.fn(async () => pricingBlock);
  Object.assign(node, { getBlock });
  const context = {
    head: { ...pricingBlock, number: 48, timestamp: 100_003 } as MinedBlock,
    networkCost: { blockNumber: 33, blockHash: pricingBlock.hash },
  };
  const ceiling = withdrawal(8_000_000n);
  await checkMainnetFee(config, "withdraw", id, ceiling, false, context);
  expect(getBlock).toHaveBeenCalledWith(33);
  await expect(checkMainnetFee(config, "withdraw", id, ceiling + 1n, false, context))
    .rejects.toThrow(/exceeds/);

  // An RPC ignoring the requested height must not substitute a different sample.
  node.send.mockResolvedValueOnce({
    oldestBlock: toQuantity(39), reward: Array(10).fill(["0xffff"]),
    gasUsedRatio: Array(10).fill(0.5),
  });
  await expect(checkMainnetFee(config, "withdraw", id, 1n, false, context))
    .rejects.toThrow(/verify the Base gas price/);
});

it("never raises the live ceiling from a stale, future or reorganized quote block", async () => {
  const { node } = baseNode();
  const getBlock = vi.fn(async (number: number) => ({
    ...pricingBlock, number, timestamp: number === 30 ? 99_989 : 100_000,
    baseFeePerGas: 500_000_000n,
  }));
  Object.assign(node, { getBlock });
  for (const networkCost of [
    { blockNumber: 30, blockHash: pricingBlock.hash },
    { blockNumber: 31, blockHash: "0x" + "ff".repeat(32) },
    { blockNumber: 34, blockHash: pricingBlock.hash },
  ]) {
    await expect(checkMainnetFee(config, "withdraw", id, withdrawal(2_460_000n) + 1n,
      false, { networkCost })).rejects.toThrow(/exceeds/);
  }
  expect(getBlock.mock.calls).toEqual([[30], [31]]);
});

it("adds each transaction's L1 data and operator fees, read from Base's oracle at the pinned block", async () => {
  const operator = (gas: bigint) => 3n * gas + 1_000n;
  const { reads } = baseNode({ operator });
  const price = nextBase + 2_460_000n;
  // A transfer's fee note is claimed with seven others in an eight-note consolidation, and an
  // inline commit is its own 200-byte transaction.
  const claim = roundUp(RELAY_BYTES * PER_BYTE + operator(gasOf("consolidate-8")), 8n);
  const transfer =
    marked(
      (5_600_000n + roundUp(gasOf("consolidate-8"), 8n)) * price +
        RELAY_BYTES * PER_BYTE +
        operator(5_600_000n) +
        claim,
    ) + 1n;
  await checkMainnetFee(config, "transfer", id, transfer);
  await expect(checkMainnetFee(config, "transfer", id, transfer + 1n)).rejects.toThrow(/exceeds/);
  const commit = gasOf("commit-root");
  const fresh =
    marked(
      (5_600_000n + roundUp(gasOf("consolidate-8"), 8n) + commit) * price +
        RELAY_BYTES * PER_BYTE +
        operator(5_600_000n) +
        claim +
        200n * PER_BYTE +
        operator(commit),
    ) + 1n;
  await checkMainnetFee(config, "transfer", id, fresh, true);
  await expect(checkMainnetFee(config, "transfer", id, fresh + 1n, true)).rejects.toThrow(
    /exceeds/,
  );
  // A consolidation is two transactions: twice the bytes.
  const consolidation =
    marked(
      (11_000_000n + roundUp(gasOf("consolidate-8"), 8n)) * price +
        2n * RELAY_BYTES * PER_BYTE +
        operator(11_000_000n) +
        claim,
    ) + 1n;
  await checkMainnetFee(config, "consolidate", id, consolidation);
  await expect(
    checkMainnetFee(config, "consolidate", id, consolidation + 1n),
  ).rejects.toThrow(/exceeds/);
  expect(reads).toContain(`getL1FeeUpperBound:${RELAY_BYTES}`);
  expect(reads).toContain("getL1FeeUpperBound:200");
  expect(reads).toContain(`getOperatorFee:${commit}`);
});

it("charges the tip recent Base blocks paid, the upper median as the relayer reads it, empty blocks left out", async () => {
  // Nine blocks that paid a tip and one empty block whose reward would otherwise be the median.
  const tips = [9n, 1n, 7n, 3n, 5n, 4n, 2n, 8n, 4n, 6n].map((t) => t * 1_000_000n);
  const used = [0.5, 0.5, 0.5, 0.5, 0.5, 0, 0.5, 0.5, 0.5, 0.5];
  baseNode({ tips, used });
  await checkMainnetFee(config, "withdraw", id, withdrawal(5_000_000n));
  await expect(
    checkMainnetFee(config, "withdraw", id, withdrawal(5_000_000n) + 1n),
  ).rejects.toThrow(/exceeds/);
  // Of an even count the upper of the two middle tips.
  baseNode({ tips: [4n, 1n, 3n, 2n].map((t) => t * 1_000_000n) });
  await checkMainnetFee(config, "withdraw", id, withdrawal(3_000_000n));
  await expect(
    checkMainnetFee(config, "withdraw", id, withdrawal(3_000_000n) + 1n),
  ).rejects.toThrow(/exceeds/);
});

it("falls back to the node's suggested tip when no recent Base block paid one", async () => {
  for (const node of [
    { tips: [] },
    { tips: [7_000_000n, 9_000_000n], used: [0, 0] },
  ]) {
    baseNode({ ...node, suggested: toQuantity(1_000_000n) });
    await checkMainnetFee(config, "withdraw", id, withdrawal(1_000_000n));
    await expect(
      checkMainnetFee(config, "withdraw", id, withdrawal(1_000_000n) + 1n),
    ).rejects.toThrow(/exceeds/);
  }
});

it.each([
  ["rewards without ratios", { history: { gasUsedRatio: undefined } }],
  ["a ratio missing", { used: [0.5] }],
  ["a ratio above one", { used: Array.from({ length: 10 }, () => 1.5) }],
  ["a reward that is not a list", { history: { reward: Array.from({ length: 10 }, () => "0x1") } }],
  ["no tip at all", { tips: [], suggested: null }],
])("refuses a Base charge when the fee history has %s", async (_, node) => {
  baseNode(node);
  await expect(checkMainnetFee(config, "withdraw", id, 1n)).rejects.toThrow(
    "The wallet could not verify the Base gas price.",
  );
});

/**
 * What a relayer running intent-service-rs's defaults quotes on Base: measured gas with 15%,
 * capped at its budget, at the next base fee plus the tip; L1 data at 98,304 bytes; a fee note's
 * claim share; an inline commit at 200 bytes; 10% markup; one share of rounding for a fee note.
 */
function honestQuote(operation: "transfer" | "withdraw" | "consolidate", tip: bigint, newRoot: boolean) {
  const allowance = (gas: bigint) => roundUp(gas * 11_500n, 10_000n);
  const min = (a: bigint, b: bigint) => (a < b ? a : b);
  const price = 5_000_000n + tip;
  const gas = {
    transfer: min(allowance(gasOf("transfer-2-relayed")), 5_600_000n),
    withdraw: min(allowance(gasOf("withdraw-2-relayed")), 5_500_000n),
    consolidate: min(allowance(gasOf("consolidate-relayed")), 11_000_000n),
  }[operation];
  let cost = gas * price + 98_304n * PER_BYTE;
  const note = operation !== "withdraw";
  if (note) cost += roundUp(allowance(gasOf("consolidate-8")) * price + 98_304n * PER_BYTE, 8n);
  if (newRoot) cost += min(allowance(gasOf("commit-root")), 1_500_000n) * price + 200n * PER_BYTE;
  return roundUp(cost * 11_000n, 10_000n) + (note ? 1n : 0n);
}

it.each(["transfer", "withdraw", "consolidate"] as const)(
  "passes an honest Base %s quote with margin and refuses the red team's 0.499 ETH",
  async (operation) => {
    for (const newRoot of [false, true]) {
      // The relayer and the wallet read the same tip: over 30% to spare.
      baseNode();
      const honest = honestQuote(operation, 2_460_000n, newRoot);
      await checkMainnetFee(config, operation, id, (honest * 13n) / 10n, newRoot);
      // The relayer read 80% more tip than the wallet reads.
      baseNode({ tips: Array.from({ length: 10 }, () => 2_400_000n) });
      await checkMainnetFee(config, operation, id, honestQuote(operation, 4_320_000n, newRoot), newRoot);
      await expect(
        checkMainnetFee(config, operation, id, 499n * 10n ** 15n, newRoot),
      ).rejects.toThrow(/exceeds/);
    }
  },
);

it("bounds each Base batch tier with its settlement's data fee shared by the slots", async () => {
  const operator = (gas: bigint) => 2n * gas;
  const { node } = baseNode({ operator });
  // A batch slot is priced one block of the fastest rise above the next block.
  const price = roundUp(nextBase * 9n, 8n) + 2_460_000n;
  const commit = gasOf("commit-root");
  const budget = (gas: bigint) => roundUp(gas * 12_000n, 10_000n);
  const claimGas = gasOf("consolidate-8");
  const quotes = paper.measurements
    .filter((row) => ["batch-4", "batch-8", "batch-16"].includes(row.id))
    .map((route) => {
      const tier = BigInt(route.id.slice(6));
      const routeGas = budget(BigInt(route.gas) + commit);
      const bytes = budget(BigInt(route.calldataBytes));
      // At least one relayed transaction's bytes: the settlement's calldata with headroom.
      expect(bytes).toBeGreaterThan(RELAY_BYTES);
      const data = roundUp(bytes * PER_BYTE + operator(routeGas), tier);
      const withdraw = marked(roundUp(routeGas, tier) * price + data);
      const claim = roundUp(RELAY_BYTES * PER_BYTE + operator(claimGas), 8n);
      const transfer =
        marked((roundUp(routeGas, tier) + budget(roundUp(claimGas, 8n))) * price + data + claim) + 1n;
      return { tier: Number(tier) as 4 | 8 | 16, withdraw, transfer };
    });
  expect(quotes).toHaveLength(3);
  await checkMainnetFee(
    config,
    "withdraw",
    id,
    quotes.map(({ tier, withdraw }) => ({ tier, fee: String(withdraw) })),
  );
  await checkMainnetFee(
    config,
    "transfer",
    id,
    quotes.map(({ tier, transfer }) => ({ tier, fee: String(transfer) })),
  );
  for (const { tier, withdraw, transfer } of quotes) {
    await expect(
      checkMainnetFee(config, "withdraw", id, [{ tier, fee: String(withdraw + 1n) }]),
    ).rejects.toThrow(/exceeds/);
    await expect(
      checkMainnetFee(config, "transfer", id, [{ tier, fee: String(transfer + 1n) }]),
    ).rejects.toThrow(/exceeds/);
  }
  // One fee history per check, and each oracle value read once.
  expect(node.send).toHaveBeenCalledTimes(8);
});

it("checks a sponsored Base deposit and its signed cap, each with the data fee once", async () => {
  const operator = (gas: bigint) => gas + 7n;
  baseNode({ operator });
  const data = RELAY_BYTES * PER_BYTE + operator(800_000n);
  const expected = marked(800_000n * (nextBase + 2_460_000n) + data);
  // The cap allows twice the next base fee for execution, not twice the tip or the data fee.
  const maximum = marked(800_000n * (2n * nextBase + 2_460_000n) + data);
  await checkMainnetFee(config, "deposit", id, { expected, maximum });
  await expect(
    checkMainnetFee(config, "deposit", id, { expected: expected + 1n, maximum }),
  ).rejects.toThrow(/exceeds/);
  await expect(
    checkMainnetFee(config, "deposit", id, { expected, maximum: maximum + 1n }),
  ).rejects.toThrow(/exceeds/);
});

it("prices a USDC charge on Base through Base's own ETH and USDC feeds", async () => {
  const token = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const position = {
    id: "0x" + token.slice(2).padStart(64, "0"),
    symbol: "USDC",
    token,
    mode: "idle" as const,
    decimals: 6,
  };
  const usdc = { ...config, sealPool: { ...config.sealPool!, positions: [position] } };
  const ethUsd = 334_512_345_678n;
  const usdcUsd = 99_990_000n;
  baseNode({
    prices: {
      [base.nativeUsd.address.toLowerCase()]: ethUsd,
      [base.assets[token].usd.address.toLowerCase()]: usdcUsd,
    },
  });
  const limit = feeTokenCeiling(withdrawal(2_460_000n), 6, ethUsd * 10n ** 10n, usdcUsd * 10n ** 10n);
  expect(limit).toBeGreaterThan(0n);
  await checkMainnetFee(usdc, "withdraw", position.id, limit);
  await expect(checkMainnetFee(usdc, "withdraw", position.id, limit + 1n)).rejects.toThrow(
    /exceeds/,
  );
});

it("requires a disclosed Base maker charge and bounds it with both proofs' bytes", async () => {
  baseNode();
  await expect(checkMainnetRfqFee(config, id)).rejects.toThrow(/disclose/);
  await checkMainnetRfqFee(config, id, "0");
  const limit = marked(11_200_000n * (nextBase + 2_460_000n) + 2n * RELAY_BYTES * PER_BYTE);
  await checkMainnetRfqFee(config, id, String(limit));
  await expect(checkMainnetRfqFee(config, id, String(limit + 1n))).rejects.toThrow(/exceeds/);
});
