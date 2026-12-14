import type { Transaction } from "ethers";

/** Recompute the effective price of a zero-value EIP-1559 settlement.
 * A receipt alone does not establish the signed fee and priority caps. */
export function settlementPrice(
  tx: Pick<
    Transaction,
    "type" | "value" | "maxFeePerGas" | "maxPriorityFeePerGas"
  >,
  baseFee: bigint | null,
): bigint | undefined {
  const { maxFeePerGas: cap, maxPriorityFeePerGas: tip } = tx;
  if (
    tx.type !== 2 ||
    tx.value !== 0n ||
    baseFee === null ||
    baseFee < 0n ||
    cap === null ||
    tip === null ||
    tip < 0n ||
    cap < baseFee ||
    cap < tip
  )
    return;
  return baseFee + tip < cap ? baseFee + tip : cap;
}
