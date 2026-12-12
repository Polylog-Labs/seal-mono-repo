import { useContext } from "react";
import type { RelayBatchGas } from "@seal-pool/sdk/stark";
import { gasAboveMedian } from "./batch-advice";
import { GasLevelConfig } from "./gas-level-config";
import { useRelayBatch } from "./relay-batch";

/**
 * Whether Ethereum's gas is high: the next base fee against its 30-day median, both from the
 * deployment's relayer (`GET /relay/batch`'s `gas`: on Sepolia, Ethereum mainnet's, the price
 * relayed fees are quoted at). The relayer keeps the median of hourly median base fees, so the
 * browser reads no fee history of its own. Nothing waits on it, and a relayer without one shows
 * nothing.
 */
export type GasLevel = RelayBatchGas;

/** How often the level is read again. */
const EVERY_MS = 60_000;

/** A gwei amount to two significant digits, whole from 10 gwei up: "12", "9.1", "0.42". */
export function gweiText(wei: bigint) {
  const gwei = Number(wei) / 1e9;
  return new Intl.NumberFormat(
    "en-US",
    gwei >= 10 ? { maximumFractionDigits: 0 } : { maximumSignificantDigits: 2 },
  ).format(gwei);
}

/**
 * How far over its 30-day median gas is, when it is more than 20% over: the whole percent above
 * it and both base fees in gwei. Undefined at or within 20%, or without a median.
 */
export function highGas(level?: GasLevel) {
  const percent = gasAboveMedian(level);
  if (percent === undefined || !level?.median30dWei) return undefined;
  return {
    percent,
    gwei: gweiText(level.baseFeeWei),
    median: gweiText(level.median30dWei),
  };
}

/**
 * The gas level while `enabled`, read again each minute. Undefined without a relayer, while it
 * is read, and when the relayer gives none.
 */
export function useGasLevel(enabled = true): GasLevel | undefined {
  const config = useContext(GasLevelConfig);
  return useRelayBatch(config, EVERY_MS, enabled)?.gas;
}
