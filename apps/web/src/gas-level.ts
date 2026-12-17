import { useContext } from "react";
import type { RelayBatchGas } from "@seal-pool/sdk/stark";
import { highGasMultiple } from "./batch-advice";
import { GasLevelConfig } from "./gas-level-config";
import { REVIEW_QUEUE_MS, useRelayBatch } from "./relay-batch";

/**
 * Whether Ethereum's gas is high: the next base fee against its 30-day median, both from the
 * deployment's relayer (`GET /relay/batch`'s `gas`: on Sepolia, Ethereum mainnet's, the price
 * relayed fees are quoted at). The relayer keeps the median of hourly median base fees, so the
 * browser reads no fee history of its own. Nothing waits on it, and a relayer without one shows
 * nothing.
 */
export type GasLevel = RelayBatchGas;

/** Keep enough precision to compare sub-gwei base fees side by side. */
export function gweiText(wei: bigint) {
  return new Intl.NumberFormat("en-US", { maximumSignificantDigits: 4 }).format(
    Number(wei) / 1e9,
  );
}

/**
 * A partial backfill is a recent median. Only 720 completed hourly buckets span 30 days.
 */
export function highGas(level?: GasLevel) {
  const multiple = highGasMultiple(level);
  if (multiple === undefined || !level?.median30dWei) return undefined;
  return {
    multiple,
    fullWindow: level.hours >= 30 * 24,
    gwei: gweiText(level.baseFeeWei),
    median: gweiText(level.median30dWei),
  };
}

/**
 * This updates the comparison only. The transaction keeps its reviewed fee.
 */
export function useGasLevel(enabled = true): GasLevel | undefined {
  const config = useContext(GasLevelConfig);
  return useRelayBatch(config, REVIEW_QUEUE_MS, enabled)?.gas;
}
