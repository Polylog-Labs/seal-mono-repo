import { useEffect, useMemo, useState } from "react";
import type { Log, Provider } from "ethers";
import { logPages } from "@seal-pool/sdk/stark";
import { accountRpc } from "./rpc";
import type { Config } from "./types";
import type { PoolEvent } from "./shield-guidance";
import { SEAL_ACTIVITY_TOPICS, sealPoolActivity } from "./seal-pool-activity";
import type { PoolEventKeys } from "./activity-detail";

const SECONDS_PER_BLOCK = 12;
/** The feed shows at most this many transactions; reading stops once it has them. */
export const POOL_ACTIVITY_LIMIT = 32;
/** Under the 2,000-block log range common to public endpoints. */
const CHUNK = 1999;
/** Limit how far back the initial read goes on a quiet pool. */
const MAX_CHUNKS = 4;
const REFRESH_MS = 60_000;

type Read = {
  config: Config;
  logs: Log[];
  /** The first block read. */
  from: number;
  head: number;
  headTime: number;
};

/** Activity older than what was first read. */
export interface OlderActivity {
  /** Earlier blocks of the pool are still unread. */
  more: boolean;
  loading: boolean;
  /** The RPC refused blocks that old. */
  refused: boolean;
  load: () => void;
}

// The SDK splits a range when the RPC accepts fewer than CHUNK blocks.
function activityReader(provider: Provider, pool: string) {
  const filter = { address: pool, topics: [SEAL_ACTIVITY_TOPICS] };
  return async (from: number, to: number) => {
    const logs: Log[] = [];
    for await (const page of logPages(provider, filter, from, to))
      logs.push(...page);
    return logs;
  };
}

/**
 * Without an account sync to reuse, read the latest pool events through the
 * user's own RPC: backwards from the head in ranges under 2,000 blocks, only the
 * activity events, stopping at the feed's limit. Then one small read a minute
 * for new blocks. Block times are estimated from the head, not fetched per event.
 */
function useOwnRead(
  config: Config,
  enabled: boolean,
): { read?: Read; older: OlderActivity } {
  const [lastRead, setRead] = useState<Read>();
  const read = lastRead?.config === config ? lastRead : undefined;
  const [loading, setLoading] = useState(false);
  const [refused, setRefused] = useState(false);
  const pool = config.pool;
  const floor = config.sealPool?.deploymentBlock ?? 0;
  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    let latest = 0;
    let oldest = 0;
    let logs: Log[] = [];
    const provider = accountRpc(config);
    const filter = activityReader(provider, pool);
    const transactions = (list: Log[]) =>
      new Set(list.map((log) => log.transactionHash)).size;
    async function initial() {
      const head = await provider.getBlock("latest");
      if (!head) return;
      logs = [];
      oldest = 0;
      let to = head.number;
      for (let i = 0; i < MAX_CHUNKS && to >= floor; i++) {
        const from = Math.max(floor, to - CHUNK + 1);
        try {
          logs = [...(await filter(from, to)), ...logs];
        } catch (error) {
          if (i === 0) throw error;
          break;
        }
        oldest = from;
        if (transactions(logs) >= POOL_ACTIVITY_LIMIT) break;
        to = from - 1;
      }
      latest = head.number;
      if (!stopped)
        setRead({
          config,
          logs,
          from: oldest || head.number,
          head: head.number,
          headTime: head.timestamp,
        });
    }
    async function update() {
      const head = await provider.getBlock("latest");
      if (!head || head.number <= latest) return;
      if (!latest || head.number - latest > CHUNK) return initial();
      const fresh = await filter(
        Math.max(latest + 1, head.number - CHUNK + 1),
        head.number,
      );
      latest = head.number;
      if (!stopped)
        setRead((now) => ({
          config,
          logs: [...(now?.logs ?? logs), ...fresh],
          from: now?.from ?? head.number,
          head: head.number,
          headTime: head.timestamp,
        }));
    }
    let timer: ReturnType<typeof setInterval> | undefined;
    initial()
      .catch(() => undefined)
      .finally(() => {
        if (!stopped)
          timer = setInterval(
            () => void update().catch(() => undefined),
            REFRESH_MS,
          );
      });
    return () => {
      stopped = true;
      if (timer) clearInterval(timer);
    };
  }, [config, enabled, floor, pool]);
  const load = () => {
    if (!read || loading || read.from <= floor) return;
    setLoading(true);
    setRefused(false);
    const to = read.from - 1;
    const from = Math.max(floor, to - CHUNK * MAX_CHUNKS + 1);
    const filter = activityReader(accountRpc(config), config.pool);
    const reads = [];
    for (let start = from; start <= to; start += CHUNK)
      reads.push(filter(start, Math.min(start + CHUNK - 1, to)));
    Promise.all(reads)
      .then((chunks) => chunks.flat())
      .then((logs) =>
        setRead((now) =>
          now?.config === config && now.from === to + 1
            ? { ...now, logs: [...logs, ...now.logs], from }
            : now,
        ),
      )
      .catch(() => setRefused(true))
      .finally(() => setLoading(false));
  };
  return {
    read: enabled ? read : undefined,
    older: { more: Boolean(read && read.from > floor), loading, refused, load },
  };
}

/** Public activity read from SealPool logs. */
export interface PoolHistory {
  /** The latest events, newest first, at most `POOL_ACTIVITY_LIMIT`. */
  events: PoolEvent[];
  /** Every event read, newest first: a filter picks from these before the limit. */
  all: PoolEvent[];
  /** How many of each kind among `all`. */
  totals: Record<PoolEvent["kind"], number>;
  /** `all` covers the pool's whole history (an account sync read every log), not only recent blocks. */
  complete: boolean;
  status: "waiting" | "ready";
  older: OlderActivity;
  /** Public log fields used to match hash-based rows against this account locally. */
  keys?: ReadonlyMap<string, PoolEventKeys>;
}

export const poolTotals = (
  events: readonly PoolEvent[],
): PoolHistory["totals"] => {
  const totals = { deposit: 0, action: 0, withdraw: 0 };
  for (const event of events) totals[event.kind]++;
  return totals;
};

export function usePoolHistory(
  config: Config,
  _account?: string,
  enabled = false,
): PoolHistory {
  const { read, older } = useOwnRead(config, enabled);
  const history = useMemo(() => {
    if (!read || !config.sealPool)
      return {
        events: [],
        all: [],
        totals: poolTotals([]),
        complete: false,
        status: "waiting" as const,
      };
    const timeOf = (block: number) =>
      (read.headTime + (block - read.head) * SECONDS_PER_BLOCK) * 1000;
    const { events: all, keys } = sealPoolActivity(
      read.logs,
      config.sealPool,
      timeOf,
    );
    return {
      events: all.slice(0, POOL_ACTIVITY_LIMIT),
      all,
      keys,
      totals: poolTotals(all),
      complete: read.from === config.sealPool.deploymentBlock,
      status: "ready" as const,
    };
  }, [read, config.sealPool]);
  return { ...history, older };
}
