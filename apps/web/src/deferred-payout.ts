import { isEth, type PoolEvent } from "@seal-pool/sdk/stark";

/** SealPool pays the recipient immediately after Payout, before the relay fee.
 * Another slot in the same transaction can pay the same address. */
export function payoutDeferred(
  payout: Extract<PoolEvent, { event: "Payout" }>,
  next: PoolEvent | undefined,
) {
  return (
    next?.event === "PayoutDeferred" &&
    next.tx.toLowerCase() === payout.tx.toLowerCase() &&
    next.payee.toLowerCase() === payout.recipient.toLowerCase() &&
    BigInt(next.amount) === BigInt(payout.assets) - BigInt(payout.fee) &&
    isEth(payout.positionId)
  );
}

/** A mined record keeps its nullifiers even after the wallet drops the proof. */
export function batchPayoutDeferred(
  logs: readonly PoolEvent[],
  hash: string,
  nullifiers: readonly string[],
) {
  const i = logs.findIndex(
    (log) =>
      log.event === "Transact" &&
      log.tx.toLowerCase() === hash.toLowerCase() &&
      log.nf.every((n) => nullifiers.includes(n)),
  );
  if (i < 0) return false;
  const payout = logs[i + 1];
  return (
    payout?.event === "Payout" &&
    payout.tx === logs[i].tx &&
    payoutDeferred(payout, logs[i + 2])
  );
}
