/** Redeem a real certified batch at the first expiry, then one second later.
 * After the relayer stops, restore the pre-queue Anvil snapshot and certify the
 * exact same proof. Both redemptions start at the same certified block. */
import assert from "node:assert/strict";
import {
  Contract,
  JsonRpcProvider,
  Wallet,
  ZeroAddress,
  getAddress,
  id,
  isError,
  keccak256,
  type Transaction,
} from "ethers";
import { SEAL_POOL } from "@seal-pool/sdk/stark";
import { devKey } from "../../lib/position-fork.ts";

interface Withdrawal {
  token: string;
  positionId: string;
  recipient: string;
  nullifiers: readonly string[];
  fee: bigint;
  shares: bigint;
  expiry: bigint;
}

interface Certified {
  rpcUrl: string;
  beforeQueue: string;
  proofs: string[];
  pool: string;
  executor: string;
  settlement: Pick<Transaction, "to" | "data" | "chainId">;
  digest: string;
  // In the order certified by the contract, which can differ from submission order.
  slots: Withdrawal[];
}

async function observe(
  { pool, executor, slots }: Certified,
  rpc: JsonRpcProvider,
  blockTag: number,
) {
  const contract = new Contract(pool, SEAL_POOL, rpc);
  const balance = async (account: string, token: string): Promise<bigint> =>
    token === ZeroAddress
      ? rpc.getBalance(account, blockTag)
      : new Contract(
          token,
          ["function balanceOf(address) view returns(uint256)"],
          rpc,
        ).balanceOf(account, { blockTag });
  const withdrawals = await Promise.all(
    slots.map(async ({ positionId, recipient, token, nullifiers }) => ({
      recipient,
      positionId,
      balance: String(await balance(recipient, token)),
      totalShares: String(await contract.totalShares(positionId, { blockTag })),
      spent: await Promise.all(
        nullifiers.map(
          (nf): Promise<boolean> => contract.nullifierSpent(nf, { blockTag }),
        ),
      ),
    })),
  );
  const executorBalances: Record<string, string> = {};
  for (const token of new Set(slots.map((s) => s.token))) {
    executorBalances[token] = String(await balance(executor, token));
  }
  return { withdrawals, executorBalances };
}

// Exercise the failed call before certification with the very same settlement.
// Its sender is distinct from the executor, so gas cannot obscure the fee delta.
async function beforeCertification(
  input: Certified,
  rpc: JsonRpcProvider,
  sender: Wallet,
) {
  const { to, data } = input.settlement;
  assert.ok(to);
  const start = await rpc.getBlockNumber();
  const before = await observe(input, rpc, start);
  await assert.rejects(
    rpc.call({ from: sender.address, to, data }),
    (error: unknown) =>
      isError(error, "CALL_EXCEPTION") &&
      error.data === id("InvalidProof()").slice(0, 10),
  );
  const sent = await sender.sendTransaction({
    to,
    data,
    gasLimit: 16_777_216n,
  });
  const receipt = await rpc.waitForTransaction(sent.hash, 1, 30_000);
  assert.ok(receipt && receipt.status === 0 && receipt.gasUsed > 0n);
  assert.equal(receipt.blockNumber, start + 1);
  assert.equal(receipt.logs.length, 0);
  const after = await observe(input, rpc, receipt.blockNumber);
  assert.deepEqual(after, before);
  return {
    hash: sent.hash,
    blockHash: receipt.blockHash,
    status: receipt.status,
    gas: Number(receipt.gasUsed),
    reason: "InvalidProof",
    before,
    after,
  };
}

async function redeem(
  input: Certified,
  rpc: JsonRpcProvider,
  sender: Wallet,
  timestamp: bigint,
  expired: number,
) {
  const { pool, executor, settlement, digest, slots } = input;
  assert.ok(settlement.to);
  const forkBlock = await rpc.getBlockNumber();
  const contract = new Contract(pool, SEAL_POOL, rpc);
  const before = await observe(input, rpc, forkBlock);
  assert.ok(timestamp <= BigInt(Number.MAX_SAFE_INTEGER));
  await rpc.send("evm_setNextBlockTimestamp", [Number(timestamp)]);
  const sent = await sender.sendTransaction({
    to: settlement.to,
    data: settlement.data,
    gasLimit: 16_777_216n,
  });
  const receipt = await sent.wait();
  assert.ok(receipt && receipt.status === 1);
  const block = receipt.blockNumber;
  assert.equal(block, forkBlock + 1);
  assert.equal((await rpc.getBlock(block))?.timestamp, Number(timestamp));
  const events = receipt.logs
    .filter((l) => l.address === getAddress(pool))
    .map((l) => SEAL_POOL.parseLog(l));
  const submitted = events.filter((e) => e?.name === "BatchSubmitted");
  assert.equal(submitted.length, 1);
  const summary = submitted[0]!.args;
  assert.equal(summary.digest, digest);
  assert.equal(summary.settled, BigInt(slots.length - expired));
  assert.equal(summary.skipped, BigInt(expired));
  const skipped = events.filter((e) => e?.name === "BatchSlotSkipped");
  assert.equal(skipped.length, expired);
  if (expired) {
    assert.equal(skipped[0]!.args.reason, await contract.SKIP_EXPIRED());
    assert.equal(
      skipped[0]!.args.slot,
      BigInt(slots.findIndex((s) => s.expiry < timestamp)),
    );
  }

  const payouts = events.filter((e) => e?.name === "Payout");
  assert.equal(payouts.length, slots.length - expired);
  const fees = new Map<string, bigint>();
  const after = await observe(input, rpc, block);
  for (const [
    index,
    { recipient, token, shares, fee, expiry },
  ] of slots.entries()) {
    const settled = expiry >= timestamp;
    const pre = before.withdrawals[index];
    const post = after.withdrawals[index];
    assert.deepEqual(pre.spent, [false, false]);
    assert.deepEqual(post.spent, [settled, settled]);
    assert.equal(
      BigInt(pre.totalShares) - BigInt(post.totalShares),
      settled ? shares : 0n,
    );
    const delta = BigInt(post.balance) - BigInt(pre.balance);
    const payout = payouts.find((e) => e?.args.recipient === recipient);
    if (settled) {
      assert.ok(payout && delta > 0n);
      assert.equal(payout.args.relayer, executor);
      assert.equal(payout.args.shares, shares);
      assert.equal(payout.args.fee, fee);
      assert.equal(delta, payout.args.assets - fee);
    } else {
      assert.equal(payout, undefined);
      assert.equal(delta, 0n);
    }
    fees.set(token, (fees.get(token) ?? 0n) + (settled ? fee : 0n));
  }
  for (const [token, expected] of fees) {
    const charged =
      BigInt(after.executorBalances[token]) -
      BigInt(before.executorBalances[token]);
    assert.equal(charged, expected, "Only settled rows pay the executor");
  }
  return {
    timestamp: Number(timestamp),
    block,
    hash: receipt.hash,
    blockHash: receipt.blockHash,
    gas: Number(receipt.gasUsed),
    settled: payouts.length,
    skipped: skipped.length,
    skippedIndex: expired ? Number(skipped[0]!.args.slot) : null,
    before,
    after,
  };
}

export async function checkBatchExpiry(input: Certified) {
  assert.equal(new URL(input.rpcUrl).hostname, "127.0.0.1");
  assert.equal(input.settlement.chainId, 31337n);
  const deadlines = input.slots
    .map((s) => s.expiry)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  assert.equal(deadlines.length, 4);
  assert.ok(
    deadlines[0] < deadlines[1],
    "Exactly one withdrawal must expire first",
  );
  const { settlement, proofs } = input;
  assert.ok(settlement.to);
  assert.equal(proofs.length, 3);
  const rpc = new JsonRpcProvider(input.rpcUrl, 31337, {
    staticNetwork: true,
    cacheTimeout: -1,
  });
  try {
    assert.equal(BigInt(await rpc.send("eth_chainId", [])), 31337n);
    assert.equal(await rpc.send("evm_revert", [input.beforeQueue]), true);
    await rpc.send("evm_setIntervalMining", [0]);
    await rpc.send("evm_setAutomine", [true]);
    const sender = new Wallet(devKey(5), rpc);
    assert.notEqual(sender.address, input.executor);
    const route = new Contract(
      settlement.to,
      ["function certified(bytes32) view returns(bool)"],
      rpc,
    );
    assert.equal(await route.certified(input.digest), false);
    const reverted = await beforeCertification(input, rpc, sender);
    assert.equal(await route.certified(input.digest), false);
    const certification: {
      hash: string;
      block: number;
      blockHash: string;
      gas: number;
      calldataHash: string;
    }[] = [];
    for (const data of proofs) {
      const tx = await sender.sendTransaction({
        to: settlement.to,
        data,
        gasLimit: 16_777_216n,
      });
      const receipt = await tx.wait();
      assert.ok(receipt && receipt.status === 1);
      certification.push({
        hash: receipt.hash,
        block: receipt.blockNumber,
        blockHash: receipt.blockHash,
        gas: Number(receipt.gasUsed),
        calldataHash: keccak256(data),
      });
    }
    assert.equal(await route.certified(input.digest), true);
    const certified = await rpc.getBlock("latest");
    assert.ok(certified?.hash && BigInt(certified.timestamp) < deadlines[0]);
    const snapshot = await rpc.send("evm_snapshot", []);
    const atExpiry = await redeem(input, rpc, sender, deadlines[0], 0);
    assert.equal(await rpc.send("evm_revert", [snapshot]), true);
    assert.equal((await rpc.getBlock("latest"))?.hash, certified.hash);
    const afterExpiry = await redeem(input, rpc, sender, deadlines[0] + 1n, 1);
    assert.notEqual(atExpiry.blockHash, afterExpiry.blockHash);
    assert.deepEqual(atExpiry.before, afterExpiry.before);
    assert.deepEqual(atExpiry.before, reverted.after);
    assert.equal(certification.at(-1)?.blockHash, certified.hash);
    return {
      calldataHash: keccak256(settlement.data),
      certifiedBlockHash: certified.hash,
      certification,
      slots: input.slots.map(({ recipient, token, expiry }) => ({
        recipient,
        token,
        expiry: Number(expiry),
      })),
      reverted,
      atExpiry,
      afterExpiry,
    };
  } finally {
    rpc.destroy();
  }
}
