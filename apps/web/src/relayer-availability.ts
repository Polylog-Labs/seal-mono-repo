import { isRelayerKey } from "./relayer-key";

/** Background key discovery and the service check can wait this long without delaying startup. */
export const RELAYER_CHECK_MS = 8_000;

export type RelayerStatus =
  | "Checking"
  | "Reachable"
  | "Offline"
  | "Reload needed";

/** The pool-wide nextIndex at an unfinalized block. Only a hint to the idle timer. */
export interface PoolTip {
  block: number;
  timestamp: number;
  leaves: number;
}

export function poolTip(value: unknown): PoolTip | undefined {
  if (!value || typeof value !== "object") return;
  const { block, timestamp, leaves } = value as PoolTip;
  if (
    Number.isSafeInteger(block) &&
    block > 0 &&
    Number.isSafeInteger(timestamp) &&
    timestamp > 0 &&
    Number.isSafeInteger(leaves) &&
    leaves >= 0 &&
    leaves < 2 ** 32
  )
    return { block, timestamp, leaves };
}

/** Offers in /relay/info. A relayer offers a service only when it says `true`. */
export function relayerOffers(info: unknown): {
  sponsorsCancellations: boolean;
  transferEnvelopes: boolean;
} {
  const value = (info ?? {}) as Record<string, unknown>;
  return {
    sponsorsCancellations: value.sponsorsCancellations === true,
    transferEnvelopes: value.transferEnvelopes === true,
  };
}

/** Availability must bind the encryption identity used by quotes and submission. */
export function relayerStatus(
  info: unknown,
  expected: { chainId: number; pool: string; submissionKey?: string },
): Exclude<RelayerStatus, "Checking"> {
  const value = info as Record<string, unknown> | null;
  if (
    !value ||
    value.transport !== "private-queue" ||
    !["profitable", "test-subsidy"].includes(String(value.mode)) ||
    !isRelayerKey(value.submissionKey) ||
    !Array.isArray(value.operations) ||
    !value.operations.every((operation) => typeof operation === "string") ||
    String(value.chainId) !== String(expected.chainId) ||
    typeof value.pool !== "string" ||
    value.pool.toLowerCase() !== expected.pool.toLowerCase()
  )
    return "Offline";
  return value.submissionKey === expected.submissionKey
    ? "Reachable"
    : "Reload needed";
}

/** Actual rates advertised per operation, falling back to the relayer's default. */
export function advertisedMarkup(pricing: unknown): string | undefined {
  if (!pricing || typeof pricing !== "object") return;
  const { serviceMarkupBps, operations } = pricing as Record<string, unknown>;
  const rates =
    operations && typeof operations === "object" && !Array.isArray(operations)
      ? Object.values(operations).map(
          (op) => op?.serviceMarkupBps ?? serviceMarkupBps,
        )
      : [];
  if (!rates.length) rates.push(serviceMarkupBps);
  if (
    !rates.every((rate) => Number.isInteger(rate) && rate >= 0 && rate <= 10000)
  )
    return;
  const low = rates.reduce((min, rate) => Math.min(min, rate), 10000) / 100;
  const high = rates.reduce((max, rate) => Math.max(max, rate), 0) / 100;
  return low === high ? `${low}%` : `${low}–${high}%`;
}
