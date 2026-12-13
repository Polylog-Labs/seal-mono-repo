import type * as providers from "ethers";

/** Hard cap on every SEAL protocol fee, in basis points (0.25%). Each launches at 0%. */
export const MAX_PROTOCOL_FEE_BPS = 25;
/** Notice, in seconds, before a fee increase can take effect. */
export const PROTOCOL_FEE_DELAY = 14 * 86400;

/** One fee's rate now and a noticed change of it. `availableAt` is 0 when none is scheduled. */
export interface FeeRate {
  bps: number;
  /** The contract's reported cap. Current and scheduled rates must also fit `MAX_PROTOCOL_FEE_BPS`. */
  cap: number;
  pending: { bps: number; availableAt: number };
}

/**
 * The protocol fees in force at one block. The only protocol fee is on trades: the intent
 * adapter's fill fee, which the solver pays on each swap or limit-order fill. Deposits,
 * withdrawals, private sends and position conversions have no fee parameter at all, so they are 0%
 * by construction.
 */
export interface ProtocolFeeSnapshot {
  block: number;
  /** `SealIntentAdapter.feeBps`. Absent when the deployment has no intent adapter. */
  intentFill?: FeeRate;
}

/** The contracts whose fees a snapshot reads. */
export interface ProtocolFeeContracts {
  intentAdapter?: string;
}

const INTENT_ABI = [
  "function feeBps() view returns (uint16)",
  "function pendingFeeBps() view returns (uint16)",
  "function feeAvailableAt() view returns (uint64)",
  "function MAX_FEE_BPS() view returns (uint16)",
  "function FEE_INCREASE_DELAY() view returns (uint256)",
];

function rate(
  bps: unknown,
  cap: unknown,
  pendingBps: unknown,
  availableAt: unknown,
): FeeRate {
  const [now, limit, next, at] = [bps, cap, pendingBps, availableAt].map(
    Number,
  );
  // The contract's own cap is reported as read: a deployment from before the 25 bps cap (Sepolia's
  // has 30) still shows its rates. A rate above SEAL's cap, now or scheduled, is refused.
  if (
    !Number.isInteger(limit) ||
    limit < 0 ||
    limit > 10_000 ||
    ![now, next].every(
      (v) => Number.isInteger(v) && v >= 0 && v <= limit && v <= MAX_PROTOCOL_FEE_BPS,
    ) ||
    !Number.isSafeInteger(at) ||
    at < 0
  )
    throw new Error("Invalid onchain fee policy");
  // Nothing is scheduled while the time is zero, whatever the stored rate.
  return {
    bps: now,
    cap: limit,
    pending: at === 0 ? { bps: 0, availableAt: 0 } : { bps: next, availableAt: at },
  };
}

/**
 * Reads the protocol fees from the chain at `blockNumber` (the head by default). Every rate is
 * the contract's own: nothing here assumes a value, so a fee of 0 reads as 0.
 */
export async function readProtocolFees(
  provider: providers.Provider,
  { intentAdapter }: ProtocolFeeContracts,
  blockNumber?: number,
): Promise<ProtocolFeeSnapshot> {
  // Sandbox fee arithmetic should not load the wallet contract client.
  const { Contract } = await import("ethers");
  const block = blockNumber ?? (await provider.getBlockNumber());
  if (!Number.isSafeInteger(block) || block < 0)
    throw new Error("Invalid fee snapshot block");
  const at = { blockTag: block };
  const snapshot: ProtocolFeeSnapshot = { block };
  const reads: Promise<void>[] = [];
  if (intentAdapter) {
    const intent = new Contract(intentAdapter, INTENT_ABI, provider);
    reads.push(
      Promise.all([
        intent.feeBps(at),
        intent.MAX_FEE_BPS(at),
        intent.pendingFeeBps(at),
        intent.feeAvailableAt(at),
        intent.FEE_INCREASE_DELAY(at),
      ]).then(([bps, cap, pending, availableAt, delay]) => {
        if (Number(delay) !== PROTOCOL_FEE_DELAY)
          throw new Error("Fee policy identity mismatch");
        snapshot.intentFill = rate(bps, cap, pending, availableAt);
      }),
    );
  }
  await Promise.all(reads);
  return snapshot;
}
