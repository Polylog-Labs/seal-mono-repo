import assert from "node:assert/strict";
import { Contract, ZeroAddress, type JsonRpcProvider } from "ethers";
import { SEAL_POOL_ABI, pvDigest } from "@seal-pool/sdk/stark";

interface Withdrawal {
  pool: string;
  sender: string;
  recipient: string;
  position: string;
  token: string;
  burned: bigint;
  scope: number[];
}

/**
 * Compare the public statement with the logs and the two blocks around a holder-paid exit.
 * The local node mines one transaction per block. The sender pays gas and a different
 * account receives the entire payout.
 */
export async function checkHolderWithdrawal(
  rpc: JsonRpcProvider,
  hash: string,
  expected: Withdrawal,
) {
  const { sender, recipient, position, token, burned } = expected;
  assert.notEqual(sender, recipient);
  const pool = new Contract(expected.pool, SEAL_POOL_ABI, rpc);
  const receipt = await rpc.getTransactionReceipt(hash);
  assert.ok(receipt);
  const tx = await receipt.getTransaction();
  assert.equal(receipt.status, 1);
  assert.equal(receipt.from, sender);
  assert.equal(receipt.to, expected.pool);
  const call = pool.interface.parseTransaction(tx);
  assert.ok(call && call.name === "transact");
  const args = call.args;
  assert.equal(args.recipient, recipient);
  assert.equal(args.relayer, ZeroAddress);
  assert.equal(args.fee, 0n);
  const events = receipt.logs
    .filter((log) => log.address === expected.pool)
    .map((log) => pool.interface.parseLog(log));
  const payouts = events.filter((event) => event?.name === "Payout");
  const spends = events.filter((event) => event?.name === "Transact");
  assert.equal(payouts.length, 1);
  assert.equal(spends.length, 1);
  const payout = payouts[0]!.args;
  const spend = spends[0]!.args;
  assert.equal(payout.positionId, BigInt(position));
  assert.equal(payout.shares, burned);
  assert.equal(payout.recipient, recipient);
  // For a zero relayer in the signed context, Payout records msg.sender.
  assert.equal(payout.relayer, sender);
  assert.equal(payout.fee, 0n);

  const before = { blockTag: receipt.blockNumber - 1 };
  const after = { blockTag: receipt.blockNumber };
  // TransactPV uses sixteen little-endian limbs per digest, then little-endian asset and share limbs.
  const pv: bigint[] = [...args.pv];
  assert.equal(pv.length, 124);
  const selectedRoot = pvDigest(pv, 0);
  const nullifiers = [pvDigest(pv, 16), pvDigest(pv, 32)];
  const commitments = [48, 64, 80].map((offset) => pvDigest(pv, offset));
  assert.notEqual(nullifiers[0], nullifiers[1]);
  assert.deepEqual(nullifiers, [spend.nf0, spend.nf1]);
  assert.deepEqual(commitments, [spend.cm0, spend.cm1, spend.cm2]);
  assert.equal(spend.memoHash, args.memoHash);
  assert.equal(spend.hint, args.hint);
  const limbs = (n: bigint, count: number, width: bigint) =>
    Array.from(
      { length: count },
      (_, i) => (n >> (width * BigInt(i))) & ((1n << width) - 1n),
    );
  assert.deepEqual(pv.slice(96, 102), limbs(BigInt(position), 6, 27n));
  assert.deepEqual(pv.slice(102, 110), limbs(burned, 8, 16n));
  const context = await pool.transactCtx(
    recipient,
    ZeroAddress,
    0n,
    args.actionHash,
    args.memoHash,
    args.hint,
    args.expiry,
    before,
  );
  assert.deepEqual(pv.slice(110, 118), [...context]);
  assert.deepEqual(pv.slice(118, 123), Array.from(expected.scope, BigInt));
  assert.equal(pv[123], 0n, "expected an ordinary withdrawal");

  const rootBefore: bigint = await pool.rootTime(selectedRoot, before);
  const rootAfter: bigint = await pool.rootTime(selectedRoot, after);
  const currentRoot: string = await pool.currentRoot(before);
  const block = await rpc.getBlock(receipt.blockNumber);
  assert.ok(block);
  assert.equal(block.hash, receipt.blockHash);
  assert.deepEqual(block.transactions, [receipt.hash]);
  if (rootBefore === 0n) {
    assert.equal(selectedRoot, currentRoot);
    assert.equal(rootAfter, BigInt(block.timestamp));
  } else {
    assert.equal(rootAfter, rootBefore);
  }
  const first: bigint = await pool.nextIndex(before);
  assert.equal(spend.firstIndex, first);
  assert.equal(await pool.nextIndex(after), first + BigInt(commitments.length));
  const spentBefore = await Promise.all(
    nullifiers.map((nf) => pool.nullifierSpent(nf, before)),
  );
  const spentAfter = await Promise.all(
    nullifiers.map((nf) => pool.nullifierSpent(nf, after)),
  );
  assert.deepEqual(spentBefore, [false, false]);
  assert.deepEqual(spentAfter, [true, true]);
  const sharesBefore: bigint = await pool.totalShares(position, before);
  const sharesAfter: bigint = await pool.totalShares(position, after);
  assert.equal(sharesBefore - sharesAfter, burned);
  const senderBefore = await rpc.getBalance(sender, before.blockTag);
  const senderAfter = await rpc.getBalance(sender, after.blockTag);
  assert.equal(senderBefore - senderAfter, receipt.fee);

  const asset = new Contract(
    token,
    ["function balanceOf(address) view returns (uint256)"],
    rpc,
  );
  const balance = ({ blockTag }: { blockTag: number }): Promise<bigint> =>
    token === ZeroAddress
      ? rpc.getBalance(recipient, blockTag)
      : asset.balanceOf(recipient, { blockTag });
  const recipientBefore = await balance(before);
  const recipientAfter = await balance(after);
  const assets: bigint = payout.assets;
  assert.ok(assets > 0n);
  assert.equal(recipientAfter - recipientBefore, assets);

  return {
    receipt,
    assets,
    evidence: {
      verifier: await pool.verifier(before),
      selectedRoot,
      currentRoot,
      rootTime: [rootBefore.toString(), rootAfter.toString()],
      nullifiers,
      spentBefore,
      spentAfter,
      commitments,
      firstIndex: first.toString(),
      senderBalance: [senderBefore.toString(), senderAfter.toString()],
      gasCost: receipt.fee.toString(),
      recipient,
      relayer: args.relayer,
      fee: payout.fee.toString(),
      payout: assets.toString(),
    },
    totalShares: [sharesBefore.toString(), sharesAfter.toString()],
    recipientBalance: [recipientBefore.toString(), recipientAfter.toString()],
  };
}
