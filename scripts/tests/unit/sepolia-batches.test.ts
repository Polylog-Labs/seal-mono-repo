import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Interface,
  Transaction,
  Wallet,
  ZeroHash,
  ZeroAddress,
  getAddress,
  keccak256,
  toBeHex,
  dataLength,
} from "ethers";
import config from "../../../config/sepolia/testnet-config.json" with { type: "json" };
import poolAbi from "../../../seal-pool/packages/sdk/src/abi/SealPool.json" with { type: "json" };
import settlementAbi from "../../../seal-pool/packages/sdk/src/abi/BatchSettlement.json" with { type: "json" };
import {
  checkSettlement,
  compareBatches,
} from "../../release/sepolia-batches.ts";

const pool = getAddress(config.sealPool.pool);
const settlement = getAddress(config.sealPool.batchSettlement);
const events = new Interface(poolAbi);
const calls = new Interface(settlementAbi);
const address = getAddress(toBeHex(9, 20));
const feeTo = getAddress(toBeHex(7, 20));
const slot = {
  recipient: address,
  relayer: feeTo,
  fee: 0n,
  memoHash: toBeHex(23, 32),
  hint: toBeHex(24, 32),
  expiry: 123n,
};
const withdrawal = { ...slot, fee: 6n };
const encode = (name: string, ...args: unknown[]) => ({
  address: pool,
  ...events.encodeEventLog(events.getEvent(name)!, args),
});
const submit = (rows: Buffer, slots: (typeof slot)[], target = pool) =>
  calls.encodeFunctionData("settle", [target, "0x", rows, slots]);

function fixture() {
  // Three real rows and one nonzero padding witness. The digest covers 16 rows.
  const all = Buffer.alloc(16 * 304);
  function put(index: number, value: bigint) {
    all.writeUInt32LE(Number((value << 32n) % 2_130_706_433n), index * 4);
  }
  function transfer(index: number) {
    const fields = [1, 2, 3, 4, 5].map((value, j) => {
      const start = index * 76 + 8 + j * 8;
      put(start, BigInt(index + 1));
      put(start + 7, BigInt(value));
      return toBeHex((BigInt(index + 1) << 224n) + BigInt(value), 32);
    });
    return encode("Transact", ...fields, index * 3, slot.memoHash, slot.hint);
  }
  const first = transfer(0);
  const second = transfer(2);
  put(2 * 76 + 48, 9n);
  put(2 * 76 + 49, 2n);
  put(2 * 76 + 54, 10n);
  put(2 * 76 + 55, 1n);
  const payout = [9n + (2n << 27n), 65546n, 65546n, address, feeTo, 6n];
  for (let i = 3; i < 16; i++) put(i * 76, 31n);
  const packed = all.subarray(0, 4 * 304);
  const slots = [slot, slot, withdrawal];
  const digest = keccak256(all);
  const logs = [
    encode("RootCommitted", ZeroHash, 0n),
    first,
    encode("BatchSlotSkipped", 1, 1),
    second,
    encode("Payout", ...payout),
    encode("PayoutDeferred", address, 65540n),
    encode("BatchSubmitted", digest, 2, 1),
  ];
  return { packed, slots, data: submit(packed, slots), logs, payout, digest };
}

test("match real rows in order with one skipped slot, one fee and a deferred payout", () => {
  const { data, logs } = fixture();
  assert.deepEqual(
    checkSettlement(data, [{ ...logs[0], address: ZeroAddress }, ...logs]),
    { settled: 2, skipped: 1, payouts: 1, withFee: 1, deferred: 1 },
  );
});

test("16 rows have no extra padding witness and all five skip reasons are valid", () => {
  const rows = Buffer.alloc(16 * 304);
  const data = submit(rows, Array(16).fill(slot));
  const logs = Array.from({ length: 16 }, (_, i) =>
    encode("BatchSlotSkipped", i, 1 + (i % 5)),
  );
  logs.push(encode("BatchSubmitted", keccak256(rows), 0, 16));
  assert.equal(checkSettlement(data, logs).skipped, 16);
});

test("reject missing, duplicate, out-of-order or inconsistent evidence", () => {
  const { data, logs, payout, digest } = fixture();
  for (const [index, event] of [
    [1, logs[3]],
    [2, encode("BatchSlotSkipped", 2, 1)],
    [2, encode("BatchSlotSkipped", 1, 6)],
    [4, encode("Payout", ...payout.with(1, 10n))],
    [4, encode("Payout", ...payout.with(2, 5n))],
    [4, encode("Payout", ...payout.with(3, feeTo))],
    [4, encode("Payout", ...payout.with(4, address))],
    [4, encode("Payout", ...payout.with(5, 0n))],
    [6, encode("BatchSubmitted", ZeroHash, 2, 1)],
    [6, encode("BatchSubmitted", digest, 3, 0)],
  ] as const)
    assert.throws(() => checkSettlement(data, logs.with(index, event)));
  assert.throws(() =>
    checkSettlement(
      data,
      logs.filter((_, i) => i !== 4),
    ),
  );
  assert.throws(() => checkSettlement(data, [...logs, ...logs]));
  assert.throws(() => checkSettlement(data, logs.slice(0, -1)));
});

test("reject a different pool, shape, padding, field encoding, fee or memo", () => {
  const { packed, slots, logs } = fixture();
  assert.throws(
    () => checkSettlement(submit(packed, slots, ZeroAddress), logs),
    /pool/,
  );
  assert.throws(
    () => checkSettlement(submit(packed.subarray(1), slots), logs),
    /length/,
  );
  assert.throws(
    () => checkSettlement(submit(packed, slots.with(0, withdrawal)), logs),
    /fee/,
  );
  assert.throws(
    () =>
      checkSettlement(
        submit(packed, slots.with(0, { ...slot, hint: ZeroHash })),
        logs,
      ),
    /transfer/,
  );
  packed[3 * 304 + 192] = 1;
  assert.throws(() => checkSettlement(submit(packed, slots), logs), /padding/);
  packed[3 * 304 + 192] = 0;
  packed.writeUInt32LE(2_130_706_433, 0);
  const digest = keccak256(
    Buffer.concat([packed, ...Array(12).fill(packed.subarray(3 * 304))]),
  );
  assert.throws(
    () =>
      checkSettlement(
        submit(packed, slots),
        logs.with(6, encode("BatchSubmitted", digest, 2, 1)),
      ),
    /Noncanonical/,
  );
});

const height = config.sealPool.deploymentBlock + 1;
const blockHash = toBeHex(999, 32);
const chainId = 11155111n;
type Reader = Parameters<typeof compareBatches>[0];

async function evidence(blockNumber = height) {
  const { data, logs } = fixture();
  const signed = await Wallet.createRandom().signTransaction({
    type: 2,
    to: settlement,
    chainId,
    data,
    gasLimit: 2_000_000n,
    maxFeePerGas: 10n,
    maxPriorityFeePerGas: 1n,
  });
  const decoded = Transaction.from(signed);
  const hash = decoded.hash!;
  const at = { blockNumber, blockHash };
  const entries = logs.map((l, index) => ({
    ...l,
    ...at,
    index,
    transactionIndex: 0,
    transactionHash: hash,
    removed: false,
  }));
  const tx = {
    ...at,
    hash,
    index: 0,
    from: decoded.from,
    to: settlement,
    type: decoded.type,
    chainId,
    data,
    signature: decoded.signature,
    gasLimit: decoded.gasLimit,
    maxFeePerGas: decoded.maxFeePerGas,
    maxPriorityFeePerGas: decoded.maxPriorityFeePerGas,
  };
  const receipt = {
    ...at,
    hash,
    index: 0,
    from: decoded.from,
    to: settlement,
    status: 1,
    gasUsed: 450000n,
    logs: entries,
  };
  const block = { number: blockNumber, hash: blockHash, transactions: [hash] };
  const reader = {
    getNetwork: async () => ({ chainId }),
    getBlock: async () => block,
    getTransaction: async () => tx,
    getTransactionReceipt: async () => receipt,
    getLogs: async () => [entries.at(-1)!],
  };
  // Only the fields used by the reader are present. No network or deployment access.
  const rpc = (overrides: Partial<typeof reader> = {}) =>
    ({ ...reader, ...overrides }) as unknown as Reader;
  return { rpc, receipt, tx, entries, block, signed };
}

test("require matching finalized calls and print only range totals", async () => {
  const { rpc, receipt, signed } = await evidence();
  let reads = 0;
  const flaky = rpc();
  const read = flaky.getTransactionReceipt;
  flaky.getTransactionReceipt = async (hash) =>
    ++reads === 1 ? null : read(hash);
  const report = await compareBatches(rpc(), flaky, height - 1, height);
  assert.equal(reads, 2);
  assert.deepEqual(report, {
    chainId: Number(chainId),
    from: height - 1,
    to: height,
    blockHash,
    batches: 1,
    settled: 2,
    skipped: 1,
    payouts: 1,
    withFee: 1,
    deferred: 1,
    signedBytes: dataLength(signed),
    gasUsed: receipt.gasUsed.toString(),
  });
});

test("scan consecutive Sepolia log ranges and count the last block once", async () => {
  const end = height + 2_000;
  const { rpc } = await evidence(end);
  const ranges: number[][] = [];
  const first = rpc();
  const second = rpc();
  for (const client of [first, second]) {
    const read = client.getLogs;
    client.getLogs = async (filter) => {
      assert.ok("fromBlock" in filter);
      ranges.push([Number(filter.fromBlock), Number(filter.toBlock)]);
      return filter.toBlock === end ? read(filter) : [];
    };
  }
  const report = await compareBatches(first, second, height, end);
  assert.equal(report.batches, 1);
  const expected = [
    [height, height + 999],
    [height + 1_000, end - 1],
    [end, end],
  ];
  assert.deepEqual(ranges, [...expected, ...expected]);
});

test("reject a provider disagreement, reorg, duplicate, missing or foreign receipt log", async () => {
  const { rpc, receipt, tx, entries, block } = await evidence();
  const log = entries.at(-1)!;
  let reads = 0;
  const moving = rpc({
    getBlock: async () => (++reads <= 3 ? block : { ...block, hash: ZeroHash }),
  });
  for (const bad of [
    rpc({
      getTransactionReceipt: async () => ({ ...receipt, gasUsed: 2_000_001n }),
    }),
    rpc({ getNetwork: async () => ({ chainId: 1n }) }),
    moving,
    rpc({ getBlock: async () => ({ ...block, number: height - 1 }) }),
    rpc({ getBlock: async () => ({ ...block, transactions: [ZeroHash] }) }),
    rpc({ getLogs: async () => [] }),
    rpc({ getLogs: async () => [log, log] }),
    rpc({ getLogs: async () => [{ ...log, removed: true }] }),
    rpc({ getLogs: async () => [{ ...log, index: log.index + 1 }] }),
    rpc({ getTransaction: async () => ({ ...tx, data: tx.data + "00" }) }),
    rpc({ getTransactionReceipt: async () => ({ ...receipt, status: 0 }) }),
    rpc({ getTransactionReceipt: async () => ({ ...receipt, gasUsed: 1n }) }),
    rpc({
      getTransactionReceipt: async () => ({
        ...receipt,
        logs: entries.with(0, { ...entries[0], transactionHash: ZeroHash }),
      }),
    }),
    rpc({
      getTransactionReceipt: async () => ({
        ...receipt,
        logs: entries.with(1, entries[0]),
      }),
    }),
  ])
    await assert.rejects(compareBatches(rpc(), bad, height - 1, height));
});

test("missing evidence and an invalid range cannot give a passing report", async () => {
  const { rpc } = await evidence();
  const empty = () => rpc({ getLogs: async () => [] });
  await assert.rejects(
    compareBatches(empty(), empty(), height, height),
    /No settlement/,
  );
  for (const [start, end] of [
    [height - 2, height],
    [height, height - 1],
    [height, height + 50000],
    [height, NaN],
  ]) {
    await assert.rejects(
      compareBatches(rpc(), rpc(), start, end),
      /inclusive range/,
    );
  }
});
