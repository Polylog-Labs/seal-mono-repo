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
  keccak256,
  type TransactionResponse,
} from "ethers";
import { SEAL_POOL } from "@seal-pool/sdk/stark";
import { devKey } from "../../lib/position-fork.ts";

interface Withdrawal {
  token: string;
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
  settlement: TransactionResponse;
  digest: string;
  // In the order certified by the contract, which can differ from submission order.
  slots: Withdrawal[];
}

async function redeem(
  { pool, executor, settlement, digest, slots }: Certified,
  rpc: JsonRpcProvider,
  sender: Wallet,
  timestamp: bigint,
  expired: number,
) {
  assert.ok(settlement.to);
  const forkBlock = await rpc.getBlockNumber();
  const contract = new Contract(pool, SEAL_POOL, rpc);
  const balances = async (
    account: string,
    token: string,
    blockTag: number,
  ): Promise<bigint> =>
    token === ZeroAddress
      ? rpc.getBalance(account, blockTag)
      : new Contract(
          token,
          ["function balanceOf(address) view returns(uint256)"],
          rpc,
        ).balanceOf(account, { blockTag });
  const spent = (nf: string, blockTag: number): Promise<boolean> =>
    contract.nullifierSpent(nf, { blockTag });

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
  for (const { recipient, token, shares, fee, nullifiers, expiry } of slots) {
    const settled = expiry >= timestamp;
    assert.equal(nullifiers.length, 2);
    for (const nf of nullifiers) {
      assert.equal(await spent(nf, forkBlock), false);
      assert.equal(await spent(nf, block), settled);
    }
    const delta =
      (await balances(recipient, token, block)) -
      (await balances(recipient, token, forkBlock));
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
      (await balances(executor, token, block)) -
      (await balances(executor, token, forkBlock));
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
    executorFees: Object.fromEntries(
      Array.from(fees, ([token, fee]) => [token, String(fee)]),
    ),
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
    for (const data of proofs) {
      const tx = await sender.sendTransaction({
        to: settlement.to,
        data,
        gasLimit: 16_777_216n,
      });
      const receipt = await tx.wait();
      assert.ok(receipt && receipt.status === 1);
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
    return {
      calldataHash: keccak256(settlement.data),
      certifiedBlockHash: certified.hash,
      atExpiry,
      afterExpiry,
    };
  } finally {
    rpc.destroy();
  }
}
