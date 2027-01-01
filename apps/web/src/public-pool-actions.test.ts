import {
  CONVERT_ADAPTER,
  INTENT_ADAPTER,
  RFQ_ADAPTER,
  SEAL_POOL,
  positionHex,
} from "@seal-pool/sdk/stark";
import {
  toBeHex,
  ZeroAddress,
  ZeroHash,
  type Interface,
  type Log,
} from "ethers";
import { expect, it } from "vitest";
import { confirmedAction, publicActionRow } from "./public-pool-actions";
import { sealPoolActivity } from "./seal-pool-activity";
import type { SealPoolDeployment } from "./types";

const usd = positionHex(1n << 160n);
const eth = positionHex(2n);
const pool = toBeHex(11, 20);
const intent = toBeHex(12, 20);
const convert = toBeHex(13, 20);
const rfq = toBeHex(14, 20);
const seal: SealPoolDeployment = {
  pool,
  chainId: 8453,
  deploymentBlock: 1,
  intentAdapter: intent,
  convertAdapter: convert,
  rfqAdapter: rfq,
  positions: [
    {
      id: usd,
      token: toBeHex(1, 20),
      symbol: "USDC",
      decimals: 6,
      mode: "aave",
    },
    { id: eth, token: ZeroAddress, symbol: "ETH", decimals: 18, mode: "aave" },
  ],
};
const word = (n: number) => toBeHex(n, 32);
let index = 0;
const emit = (abi: Interface, address: string, name: string, args: unknown[]) =>
  ({
    ...abi.encodeEventLog(name, args),
    address,
    transactionHash: word(30),
    blockNumber: 40,
    index: index++,
  }) as unknown as Log;
const proof = (n: number) =>
  emit(SEAL_POOL, pool, "Transact", [
    word(100 + n),
    ZeroHash,
    word(n),
    ZeroHash,
    ZeroHash,
    n,
    ZeroHash,
    ZeroHash,
  ]);
const payout = (to: string, amount: bigint) =>
  emit(SEAL_POOL, pool, "Payout", [usd, amount, amount, to, ZeroAddress, 0n]);
const deposit = (cm: number, amount: bigint) =>
  emit(SEAL_POOL, pool, "Deposit", [
    eth,
    word(cm),
    cm,
    amount,
    amount,
    ZeroHash,
  ]);
const fill = (cm: number, amount: bigint, credit: bigint) =>
  emit(INTENT_ADAPTER, intent, "IntentFilled", [
    word(200 + cm),
    ZeroAddress,
    usd,
    eth,
    amount,
    credit,
    0n,
    credit,
    word(cm),
  ]);
function activity(...logs: Log[]) {
  const { events, keys } = sealPoolActivity(logs, seal, () => 0);
  return events.reverse().map((row) => keys.get(row.id)!);
}

it("pairs batched sells and credits in order and independently verifies each adapter event", () => {
  const a = 1_000_000_000_000_000n;
  const b = 2_500_000_000_000_000n;
  const [first, second, unrelated] = activity(
    proof(1),
    payout(intent, 2_000_000n),
    proof(2),
    payout(intent, 5_000_000n),
    deposit(3, a),
    deposit(4, b),
    deposit(5, 1n),
  );
  expect(unrelated.deposits[0].commitment).toBe(word(5));
  const logs = [fill(4, 5_000_000n, b), fill(3, 2_000_000n, a)];
  expect(confirmedAction(seal, first, [logs[0]])).toBeUndefined();
  for (const [key, sold, bought] of [
    [first, "2 USDC", "0.001 ETH"],
    [second, "5 USDC", "0.0025 ETH"],
  ] as const) {
    const action = confirmedAction(seal, key, logs);
    expect(publicActionRow(seal, key, action)).toEqual({
      title: "Swap",
      swap: {
        sold: { symbol: "USDC", text: sold },
        bought: { symbol: "ETH", text: bought, state: "received" },
      },
    });
  }
});

it("ignores pool events emitted by another contract", () => {
  const real = proof(10);
  const other = { ...deposit(11, 12n), address: convert } as Log;
  const rows = activity(real, other);
  expect(rows).toHaveLength(1);
  expect(rows[0].deposits).toEqual([]);
});

it("keeps an unconfirmed action hidden even with a similar trade in the same block", () => {
  const [key] = activity(proof(11), payout(intent, 2n), deposit(12, 3n));
  const real = fill(12, 2n, 3n);
  const logs = [
    { ...real, removed: true },
    { ...real, address: convert },
    { ...real, transactionHash: word(900) },
    { ...real, blockNumber: 39 },
    fill(13, 2n, 3n),
    fill(12, 5n, 3n),
    fill(12, 2n, 4n),
    emit(INTENT_ADAPTER, intent, "IntentFilled", [
      word(1),
      ZeroAddress,
      eth,
      usd,
      2n,
      3n,
      0n,
      3n,
      word(12),
    ]),
  ] as Log[];
  const result = confirmedAction(seal, key, logs);
  expect(result).toBeUndefined();
  expect(publicActionRow(seal, key, result)).toEqual({
    title: "Private action",
  });
});

it("labels only the two confirmed quote legs and reveals no amounts", () => {
  const rows = activity(proof(14), proof(15), proof(16));
  const logs = [
    emit(RFQ_ADAPTER, rfq, "RfqSettled", [word(90), word(14), word(15)]),
  ];
  expect(
    rows.map((key) =>
      publicActionRow(seal, key, confirmedAction(seal, key, logs)),
    ),
  ).toEqual([
    { title: "Private quote" },
    { title: "Private quote" },
    { title: "Private action" },
  ]);
});

it("distinguishes a confirmed position conversion and note consolidation from an ordinary transfer", () => {
  const [key, combined, transfer] = activity(
    proof(17),
    payout(convert, 4n),
    deposit(18, 4n),
    emit(SEAL_POOL, pool, "Consolidate", [
      Array.from({ length: 8 }, (_, i) => word(20 + i)),
      word(19),
      0,
      ZeroHash,
      ZeroHash,
    ]),
    proof(29),
  );
  const logs = [
    emit(CONVERT_ADAPTER, convert, "Converted", [
      usd,
      eth,
      4n,
      4n,
      5n,
      word(18),
    ]),
  ];
  expect(publicActionRow(seal, key, confirmedAction(seal, key, logs))).toEqual({
    title: "Position conversion",
  });
  expect(publicActionRow(seal, combined)).toEqual({
    title: "Note consolidation",
  });
  expect(publicActionRow(seal, transfer)).toEqual({ title: "Private action" });
});
