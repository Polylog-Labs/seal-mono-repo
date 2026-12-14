import assert from "node:assert/strict";
import { test } from "node:test";
import { Transaction, Wallet, ZeroAddress, ZeroHash, toQuantity } from "ethers";
import { EIP7825_TX_GAS_CAP as cap } from "../../lib/deploy-gas.ts";
import { forkGas, signedForkCall } from "../support/fork-gas.ts";

const account = Wallet.createRandom();
const tx = Transaction.from(
  await account.signTransaction({
    type: 2,
    chainId: 31337,
    to: ZeroAddress,
    data: "0x1234",
    gasLimit: 40_000n,
    maxFeePerGas: 12n,
    maxPriorityFeePerGas: 3n,
  }),
);
const hash = tx.hash!;
const block = {
  number: 25,
  hash: ZeroHash,
  parentHash: "0x" + "11".repeat(32),
  baseFeePerGas: 10n,
  transactions: [hash],
};
const receipt = {
  hash,
  from: account.address,
  to: tx.to,
  blockHash: block.hash,
  blockNumber: block.number,
  index: 0,
  status: 1,
  gasPrice: 12n,
  gasUsed: 22_000n,
};
const rpc = {
  async send(method: string, args: unknown[]) {
    assert.equal(method, "eth_estimateGas");
    assert.deepEqual(args, [
      {
        from: account.address,
        to: tx.to,
        data: tx.data,
        gas: toQuantity(cap),
        value: "0x0",
      },
      "0x18",
    ]);
    return toQuantity(28_000n);
  },
};

test("bind the signed call to the reported hash, signer and target", async () => {
  const read = { send: async () => tx.serialized };
  const signed = await signedForkCall(read, hash, account.address, ZeroAddress);
  assert.equal(signed.serialized, tx.serialized);
  for (const [id, from, to] of [
    [ZeroHash, account.address, ZeroAddress],
    [hash, ZeroAddress, ZeroAddress],
    [hash, account.address, account.address],
  ]) {
    await assert.rejects(
      signedForkCall(read, id, from, to),
      /signed fork transaction/,
    );
  }
  await assert.rejects(
    signedForkCall(
      { send: async () => tx.unsignedSerialized },
      hash,
      account.address,
      ZeroAddress,
    ),
    /signed fork transaction/,
  );
});

test("fork reports distinguish the parent estimate, signed limit and receipt charge", async () => {
  const report = await forkGas(rpc, block, tx, receipt);
  assert.deepEqual(report, {
    parentBlockHash: block.parentHash,
    parentEstimate: 28_000,
    gasLimit: 40_000,
    gas: 22_000,
    gasPriceWei: "12",
    feeWei: "264000",
  });
  // A second estimate can be conservative. Do not substitute it for the charge.
  const high = await forkGas(
    { send: async () => toQuantity(cap) },
    block,
    tx,
    receipt,
  );
  assert.equal(high.parentEstimate, Number(cap));
  assert.equal(high.feeWei, report.feeWei);
});

test("fork gas evidence must identify the first transaction in the inclusion block", async () => {
  for (const other of [
    { index: 1 },
    { hash: ZeroHash },
    { from: ZeroAddress },
    { to: account.address },
    { blockNumber: 24 },
    { blockHash: block.parentHash },
    { status: 0 },
    { gasUsed: 0n },
    { gasUsed: tx.gasLimit + 1n },
    { gasPrice: 11n },
  ]) {
    await assert.rejects(
      forkGas(rpc, block, tx, { ...receipt, ...other }),
      /receipt|price/,
    );
  }
  await assert.rejects(
    forkGas(rpc, { ...block, transactions: [ZeroHash, hash] }, tx, receipt),
    /receipt/,
  );
  const changed = Transaction.from(tx);
  changed.gasLimit++;
  await assert.rejects(forkGas(rpc, block, changed, receipt), /receipt/);
});

test("fork reports reject invalid gas limits, unsupported calls and missing estimates", async () => {
  for (const raw of ["0x0", "0x01", "20000", null, toQuantity(cap + 1n)]) {
    await assert.rejects(
      forkGas({ send: async () => raw }, block, tx, receipt),
      /estimate/,
    );
  }
  for (const change of [
    { gasLimit: cap + 1n },
    { chainId: 1n },
    { value: 1n },
    { accessList: [{ address: ZeroAddress, storageKeys: [] }] },
  ]) {
    const other = Transaction.from(
      await account.signTransaction({
        type: 2,
        chainId: 31337,
        to: tx.to,
        data: tx.data,
        gasLimit: tx.gasLimit,
        maxFeePerGas: 12n,
        maxPriorityFeePerGas: 3n,
        ...change,
      }),
    );
    await assert.rejects(
      forkGas(rpc, { ...block, transactions: [other.hash!] }, other, {
        ...receipt,
        hash: other.hash!,
      }),
      /fork transaction/,
    );
  }
});
