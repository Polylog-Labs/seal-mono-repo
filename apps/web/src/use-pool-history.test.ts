import { expect, it } from "vitest";
import {
  parseEther,
  toBeHex,
  ZeroAddress,
  ZeroHash,
  type Log,
  type Provider,
} from "ethers";
import { SEAL_POOL, positionHex } from "@seal-pool/sdk/stark";
import { sealPoolActivity } from "./seal-pool-activity";
import { activityPages } from "./use-pool-history";
const POOL = `0x${"11".repeat(20)}`;
const ALICE = `0x${"aa".repeat(20)}`;
const BOB = `0x${"bb".repeat(20)}`;

it("crosses empty ranges and unrelated deposits in one request for older private actions", async () => {
  const seal = {
    pool: POOL,
    chainId: 8453,
    deploymentBlock: 12,
    positions: [],
  };
  const head = {
    number: 1_000_000,
    timestamp: 1_800_000_000,
    hash: toBeHex(70, 32),
  };
  const height = head.number - 600_000 - 315_760;
  const logs = [
    ...Array.from({ length: 32 }, (_, i) => ({
      ...SEAL_POOL.encodeEventLog("Deposit", [
        positionHex(1n),
        toBeHex(i + 1, 32),
        i,
        1,
        1,
        ZeroHash,
      ]),
      blockNumber: head.number - 650_000,
      index: i,
    })),
    {
      ...SEAL_POOL.encodeEventLog("Transact", [
        toBeHex(34, 32),
        ZeroHash,
        toBeHex(35, 32),
        ZeroHash,
        ZeroHash,
        32,
        ZeroHash,
        ZeroHash,
      ]),
      blockNumber: height,
      index: 0,
    },
  ].map((log) => ({
    ...log,
    address: POOL,
    transactionHash: toBeHex(log.blockNumber, 32),
  }));
  const ranges: number[][] = [];
  const rpc = {
    async getLogs({
      fromBlock,
      toBlock,
    }: {
      fromBlock: number;
      toBlock: number;
    }) {
      ranges.push([fromBlock, toBlock]);
      return logs.filter(
        ({ blockNumber }) => blockNumber >= fromBlock && blockNumber <= toBlock,
      );
    },
  } as unknown as Provider;
  let before = head.number + 1;
  for await (const page of activityPages(rpc, seal, head, before)) {
    expect(page.events).toHaveLength(0);
    before = page.from;
  }
  expect(ranges).toHaveLength(12);
  const events = [];
  for await (const page of activityPages(rpc, seal, head, before, "action"))
    events.push(...page.events);
  expect(events).toHaveLength(33);
  expect(events.at(-1)).toMatchObject({
    kind: "action",
    time: head.timestamp * 1000 - (head.number - height) * 200,
  });
  expect(ranges[0][1]).toBe(head.number);
  for (let i = 1; i < ranges.length; ++i)
    expect(ranges[i][1]).toBe(ranges[i - 1][0] - 1);
  expect(ranges.at(-1)?.[0]).toBe(seal.deploymentBlock);
});

it("finds the first Ethereum row beyond four empty provider-limited pages", async () => {
  const seal = { pool: POOL, chainId: 1, deploymentBlock: 1, positions: [] };
  const head = {
    number: 30_000,
    timestamp: 1_800_000_000,
    hash: toBeHex(70, 32),
  };
  const height = head.number - 6001;
  const rpc = {
    async getLogs({
      fromBlock,
      toBlock,
    }: {
      fromBlock: number;
      toBlock: number;
    }) {
      if (toBlock - fromBlock + 1 > 1500)
        throw new Error("maximum 1500 blocks");
      if (fromBlock > height || toBlock < height) return [];
      return [
        {
          ...SEAL_POOL.encodeEventLog("Deposit", [
            positionHex(1n),
            toBeHex(1, 32),
            0,
            1,
            1,
            ZeroHash,
          ]),
          address: POOL,
          transactionHash: toBeHex(10, 32),
          blockNumber: height,
          index: 0,
        },
      ];
    },
  } as unknown as Provider;
  const pages = [];
  for await (const page of activityPages(rpc, seal, head, head.number + 1))
    pages.push(page.events);
  expect(pages).toHaveLength(5);
  expect(pages.flat()).toMatchObject([
    { kind: "deposit", time: head.timestamp * 1000 - 6001 * 12_000 },
  ]);
});

it("groups hash-based fills, fee-only actions, and withdrawals in the public feed", () => {
  let index = 0;
  const pos = positionHex(1n << 160n);
  const depositTx = toBeHex(301, 32);
  const fillTx = toBeHex(302, 32);
  const batchTx = toBeHex(303, 32);
  const make = (tx: string, name: string, values: unknown[]) =>
    ({
      ...SEAL_POOL.encodeEventLog(name, values),
      address: POOL,
      transactionHash: tx,
      blockNumber: 10,
      index: index++,
    }) as unknown as Log;
  const deposit = (tx: string, cm: number, amount: bigint) =>
    make(tx, "Deposit", [pos, toBeHex(cm, 32), 1, amount, amount, ZeroHash]);
  const transact = (tx: string, nf: number, cm: number) =>
    make(tx, "Transact", [
      toBeHex(nf, 32),
      ZeroHash,
      toBeHex(cm, 32),
      ZeroHash,
      ZeroHash,
      2,
      ZeroHash,
      ZeroHash,
    ]);
  const payout = (tx: string, recipient: string, assets: bigint, fee = 0n) =>
    make(tx, "Payout", [pos, assets, assets, recipient, ALICE, fee]);
  const { events: feed, keys } = sealPoolActivity(
    [
      deposit(depositTx, 20, parseEther("10")),
      transact(fillTx, 41, 21),
      payout(fillTx, BOB, parseEther("1")),
      deposit(fillTx, 22, parseEther("0.99")),
      transact(batchTx, 42, 23),
      payout(batchTx, ZeroAddress, 1n, 1n),
      transact(batchTx, 43, 24),
      payout(batchTx, ALICE, parseEther("2")),
      make(batchTx, "RootCommitted", [toBeHex(25, 32), 10]),
    ],
    {
      chainId: 1,
      pool: POOL,
      deploymentBlock: 1,
      intentAdapter: BOB,
      positions: [
        {
          id: pos,
          token: ZeroAddress,
          symbol: "ETH",
          decimals: 18,
          mode: "aave",
        },
      ],
    },
    () => 1000,
  );
  expect(feed.map((e) => [e.kind, e.symbol, e.amount])).toEqual([
    ["withdraw", "ETH", 2],
    ["action", undefined, undefined],
    ["action", "ETH", undefined],
    ["deposit", "ETH", 10],
  ]);
  expect(keys.get(feed[0].id)).toMatchObject({
    batched: true,
    nullifiers: ["43"],
  });
  expect(keys.get(feed[1].id)).toMatchObject({
    batched: true,
    nullifiers: ["42"],
    withdrawals: [],
  });
  expect(keys.get(feed[2].id)).toMatchObject({
    batched: false,
    commitments: ["21", "22"],
    hints: [],
  });
});
