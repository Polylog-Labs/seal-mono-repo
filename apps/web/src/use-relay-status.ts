import { useEffect } from "react";
import { relayClient } from "@seal-pool/sdk/stark";
import {
  relayStatus,
  relayUnreachable,
  updateActionProgress,
  type ActionProgress,
} from "./action-progress";
import { readIntentStatus } from "./intent-status";
import type { Config } from "./types";

/** How often the relayer's status is read: its status budget allows a poll every 2 s per action. */
export const RELAY_STATUS_POLL_MS = 2_000;

/**
 * Reads the relayer's status of the action in progress (`GET /relay/status/{quote.id}`) every
 * two seconds, from its acceptance until its transaction is out and confirmed on chain, it
 * fails, or it is done. Each read moves the action's steps; a read that fails only says the
 * relayer couldn't be reached, as the wallet still follows the chain.
 */
export function useRelayStatus(
  config: Config,
  progress: ActionProgress | undefined,
) {
  const id = progress?.statusId;
  const polling = Boolean(
    id &&
      progress?.method === "relayer" &&
      !progress.failed &&
      (progress.stage === "queued" || progress.stage === "broadcast"),
  );
  const url = config.relayerUrl;
  const pool = config.sealPool?.pool;
  const chainId = config.chainId;
  useEffect(() => {
    if (!polling || !id || !url || !pool) return;
    const client = relayClient({ url, chainId: BigInt(chainId), pool });
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      try {
        const wire = await client.status(id);
        if (stopped) return;
        updateActionProgress((current) =>
          current.statusId === id
            ? relayStatus(current, readIntentStatus(wire, current.relay))
            : current,
        );
      } catch {
        if (stopped) return;
        updateActionProgress((current) =>
          current.statusId === id ? relayUnreachable(current) : current,
        );
      }
      if (!stopped) timer = setTimeout(read, RELAY_STATUS_POLL_MS);
    };
    void read();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [polling, id, url, pool, chainId]);
}
