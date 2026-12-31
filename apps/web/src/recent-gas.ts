import { toQuantity } from "ethers";
import type { NetworkFeeRpc } from "@seal-pool/sdk/network-fees";

/**
 * The tip a relayer charges, as intent-service-rs reads it (domain/quote.rs `median_tip`): the
 * median of the ten blocks' median rewards up to `block`, the upper one of an even count, empty
 * blocks left out. Only use the node's suggestion if no block paid a tip. On both Ethereum
 * and Base the suggestion can be far below what transactions paid.
 */
export async function recentGas(
  rpc: Pick<NetworkFeeRpc, "send">,
  block: number | "latest",
  pinned: boolean,
) {
  const history = (await rpc.send("eth_feeHistory", [
    toQuantity(10),
    block === "latest" ? block : toQuantity(block),
    [50],
  ])) as {
    oldestBlock?: unknown;
    baseFeePerGas?: unknown;
    reward?: unknown;
    gasUsedRatio?: unknown;
  } | null;
  const rewards = Array.isArray(history?.reward) ? history.reward : [];
  if (
    pinned &&
    (typeof history?.oldestBlock !== "string" ||
      rewards.length !== 10 ||
      block === "latest" ||
      BigInt(history.oldestBlock) + 9n !== BigInt(block))
  )
    return undefined;
  const tips: bigint[] = [];
  if (rewards.length) {
    const used = history?.gasUsedRatio;
    if (!Array.isArray(used) || used.length !== rewards.length)
      return undefined;
    for (const [index, reward] of rewards.entries()) {
      const ratio = used[index];
      if (
        !Array.isArray(reward) ||
        reward.length !== 1 ||
        typeof reward[0] !== "string" ||
        typeof ratio !== "number" ||
        !(ratio >= 0 && ratio <= 1)
      )
        return undefined;
      if (ratio > 0) {
        const tip = BigInt(reward[0]);
        if (tip < 0n) return undefined;
        tips.push(tip);
      }
    }
  }
  tips.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const fees = history?.baseFeePerGas;
  const next =
    Array.isArray(fees) && fees.length === rewards.length + 1
      ? fees.at(-1)
      : undefined;
  const tip = tips.length
    ? tips[tips.length >> 1]
    : await rpc.send("eth_maxPriorityFeePerGas", []);
  if (typeof tip !== "bigint" && typeof tip !== "string") return undefined;
  return {
    priority: BigInt(tip),
    nextBaseFee:
      typeof next === "string" && /^0x[0-9a-f]+$/i.test(next)
        ? BigInt(next)
        : undefined,
  };
}
