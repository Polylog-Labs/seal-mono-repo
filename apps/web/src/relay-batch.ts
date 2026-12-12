import { useEffect, useState } from "react";
import { relayClient, type RelayBatchState } from "@seal-pool/sdk/stark";
import type { Config } from "./types";

/**
 * The deployment's relayer's batch queue (`GET /relay/batch`, checked by the SDK's
 * `validateRelayBatchState`): who waits, its coverage and forecasts, and the gas against its
 * 30-day median. Read only where the deployment has a relayer, never in a preview; a read that
 * fails gives nothing, and is tried again at the next interval.
 */
export type RelayBatchConfig = Pick<
  Config,
  "chainId" | "relayerUrl" | "sealPool" | "preview"
>;

const readings = new Map<string, { at: number; state?: RelayBatchState }>();
const pending = new Map<string, Promise<RelayBatchState | undefined>>();

const keyOf = (config: RelayBatchConfig) =>
  config.relayerUrl && config.sealPool && !config.preview
    ? `${config.relayerUrl}|${config.sealPool.pool.toLowerCase()}`
    : "";

/**
 * The queue now, read at most once per `maxAgeMs` per relayer: the review, Activity and the gas
 * notice each poll it, and share what one of them read. Undefined when it can't be read.
 */
export function readRelayBatch(
  config: RelayBatchConfig,
  maxAgeMs: number,
  fetcher: typeof fetch = fetch,
): Promise<RelayBatchState | undefined> {
  const key = keyOf(config);
  if (!key) return Promise.resolve(undefined);
  const known = readings.get(key);
  if (known && Date.now() - known.at < maxAgeMs)
    return Promise.resolve(known.state);
  const running = pending.get(key);
  if (running) return running;
  const read = relayClient({
    url: config.relayerUrl!,
    chainId: BigInt(config.chainId),
    pool: config.sealPool!.pool,
    fetch: fetcher,
    // A read the relayer turns away waits for the next interval, never longer.
    retryAfterLimitSeconds: 0,
  })
    .batch()
    .catch(() => undefined)
    .then((state) => {
      readings.set(key, { at: Date.now(), state });
      return state;
    })
    .finally(() => pending.delete(key));
  pending.set(key, read);
  return read;
}

/** Forgets every reading, for tests. */
export function clearRelayBatch() {
  readings.clear();
  pending.clear();
}

/**
 * The queue while `enabled`, read again every `everyMs` (the review every 12 s, a waiting slot's
 * card every 30 s, the gas notice every minute). Undefined until read, and when it can't be.
 */
export function useRelayBatch(
  config: RelayBatchConfig | undefined,
  everyMs: number,
  enabled = true,
): RelayBatchState | undefined {
  const [state, setState] = useState<RelayBatchState>();
  const key = enabled && config ? keyOf(config) : "";
  useEffect(() => {
    if (!key || !config) {
      setState(undefined);
      return;
    }
    let active = true;
    const refresh = () =>
      void readRelayBatch(config, everyMs / 2).then(
        (next) => active && setState(next),
      );
    refresh();
    const timer = setInterval(refresh, everyMs);
    return () => {
      active = false;
      clearInterval(timer);
    };
    // The config's identity changes on every render of some callers: its key is what counts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, everyMs]);
  return state;
}
