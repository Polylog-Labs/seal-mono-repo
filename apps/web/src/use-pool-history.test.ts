import { expect, it } from "vitest";
import { parseEther, toBeHex, ZeroAddress, ZeroHash, type Log } from "ethers";
import { SEAL_POOL, positionHex } from "@seal-pool/sdk/stark";
import { sealPoolActivity } from "./seal-pool-activity";
const POOL = `0x${"11".repeat(20)}`;
const ALICE = `0x${"aa".repeat(20)}`;
const BOB = `0x${"bb".repeat(20)}`;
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
