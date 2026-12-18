import assert from "node:assert/strict";
import {
  Contract,
  dataLength,
  formatUnits,
  type JsonRpcProvider,
  type Transaction,
  type TransactionReceipt,
} from "ethers";
import { retry, sleep } from "./deploy-chain.ts";
import { maxOf, minOf } from "./deploy-gas.ts";

type FeeSample = { base: bigint; tip: bigint };
type Bid = { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };

/** The cap includes the tip. The EIP-1559 signer sets a hard bound even if the
 * price changes between the last sample and inclusion. The sender pays the
 * actual base fee plus the tip, up to this cap. Never reprice a saved signature. */
export async function waitForGas(
  limit: bigint,
  read: () => Promise<FeeSample>,
  saved?: Bid,
  pause: () => Promise<unknown> = () => sleep(12_000),
): Promise<Bid> {
  assert.ok(limit > 1n, "Set a positive per-gas limit above one wei");
  const maxFeePerGas = saved?.maxFeePerGas ?? limit - 1n;
  assert.ok(
    maxFeePerGas > 0n && maxFeePerGas < limit,
    "Saved gas cap exceeds the new limit",
  );
  for (;;) {
    const { base, tip } = await retry(read);
    assert.ok(base >= 0n && tip >= 0n, "Invalid network fees");
    // Some nodes suggest a tip larger than the entire operator budget.
    const maxPriorityFeePerGas =
      saved?.maxPriorityFeePerGas ?? maxOf(1n, minOf(tip, limit / 10n));
    assert.ok(
      maxPriorityFeePerGas >= 0n && maxPriorityFeePerGas <= maxFeePerGas,
      "Invalid deployment tip",
    );
    if (base + maxPriorityFeePerGas <= maxFeePerGas)
      return { maxFeePerGas, maxPriorityFeePerGas };
    console.error(
      "Waiting for gas. Base fee plus tip " +
        formatUnits(base + maxPriorityFeePerGas, "gwei") +
        " gwei, maximum " +
        formatUnits(maxFeePerGas, "gwei") +
        " gwei.",
    );
    await pause();
  }
}

export async function deploymentFees(
  rpc: JsonRpcProvider,
  chainId: number,
  live: boolean,
): Promise<FeeSample> {
  const [chain, head, tip] = await Promise.all([
    rpc.send("eth_chainId", []),
    rpc.getBlock("latest"),
    rpc.send("eth_maxPriorityFeePerGas", []),
  ]);
  assert.equal(BigInt(chain), BigInt(chainId), "Deployment chain changed");
  assert.ok(head && head.baseFeePerGas != null, "Missing EIP-1559 base fee");
  if (live)
    assert.ok(
      Math.abs(Date.now() / 1000 - head.timestamp) < 120,
      "Stale RPC head",
    );
  return { base: head.baseFeePerGas, tip: BigInt(tip) };
}

export function deploymentGasLimit(
  estimate: bigint,
  cap: number,
  blockGasLimit: bigint,
) {
  const gas = (estimate * 120n + 99n) / 100n;
  assert.ok(
    estimate > 0n && gas <= BigInt(cap) && gas <= blockGasLimit / 2n,
    "Deployment estimate exceeds gas limits",
  );
  return gas;
}

const feesAbi = [
  "function getL1FeeUpperBound(uint256 unsignedSize) view returns(uint256)",
  "function getOperatorFee(uint256 gasUsed) view returns(uint256)",
];

/** L1 data and operator charges on Base sit outside maxFeePerGas. Reserve
 * headroom before broadcast and reconcile against each included transaction. */
export async function baseFeeReserve(
  rpc: JsonRpcProvider,
  oracle: string,
  tx: Transaction,
) {
  const gas = new Contract(oracle, feesAbi, rpc);
  const blockTag = await rpc.getBlockNumber();
  const [data, operator] = await Promise.all([
    gas.getL1FeeUpperBound(dataLength(tx.unsignedSerialized), { blockTag }),
    gas.getOperatorFee(tx.gasLimit, { blockTag }),
  ]);
  return 2n * (BigInt(data) + BigInt(operator));
}

export async function includedCost(
  rpc: JsonRpcProvider,
  receipt: TransactionReceipt,
  oracle: string | undefined,
  live: boolean,
) {
  const execution = receipt.gasUsed * receipt.gasPrice;
  // A vanilla Anvil fork only debits execution gas.
  if (!oracle || !live) return execution;
  const raw = await retry(() =>
    rpc.send("eth_getTransactionReceipt", [receipt.hash]),
  );
  assert.ok(
    raw?.transactionHash === receipt.hash &&
      raw.blockHash === receipt.blockHash &&
      typeof raw.l1Fee === "string" &&
      /^0x[0-9a-f]+$/i.test(raw.l1Fee),
    "Missing Base L1 receipt fee",
  );
  const operator = await retry(() =>
    new Contract(oracle, feesAbi, rpc).getOperatorFee(receipt.gasUsed, {
      blockTag: receipt.blockNumber,
    }),
  );
  return execution + BigInt(raw.l1Fee) + BigInt(operator);
}
