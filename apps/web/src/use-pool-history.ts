import { useEffect, useMemo, useState } from "react";
import type { Provider } from "ethers";
import { logRanges, type PoolView } from "@seal-pool/sdk/stark";
import { accountRpc } from "./rpc";
import type { Config, SealPoolDeployment } from "./types";
import type { PoolEvent } from "./shield-guidance";
import {
  SEAL_ACTIVITY_TOPICS,
  decodedPoolActivity,
  sealPoolActivity,
} from "./seal-pool-activity";
import type { PoolEventKeys } from "./activity-detail";

export const POOL_ACTIVITY_LIMIT = 32;
/** Aim for a day of recent activity, even on a fast chain. Bound the work on
 * empty pools and providers that only serve small ranges. */
const DAY_MS = 86_400_000;
const MAX_INITIAL_PAGES = 12;
const REFRESH_MS = 60_000;

type Filter = "all" | PoolEvent["kind"];
type Head = Pick<PoolView["head"], "number" | "timestamp" | "hash">;
type Read = ReturnType<typeof decodedPoolActivity> & {
  from: number;
  head: Head;
};

/** Base's native blocks are 200 ms apart. Ethereum slots are 12 s and can be skipped. */
function timeAt(chainId: number, head: Head) {
  const blockMs = chainId === 8453 || chainId === 84532 ? 200 : 12_000;
  return (block: number) =>
    head.timestamp * 1000 + (block - head.number) * blockMs;
}

function append(newer: Read, older: Read): Read {
  if (!older.events.length) return { ...newer, from: older.from };
  if (!newer.events.length) return { ...older, head: newer.head };
  return {
    head: newer.head,
    from: older.from,
    events: [...newer.events, ...older.events],
    keys: new Map([...newer.keys, ...older.keys]),
  };
}

const filter = (seal: SealPoolDeployment) => ({
  address: seal.pool,
  topics: [SEAL_ACTIVITY_TOPICS],
});

/** Only whole blocks cross a page boundary. Keep each successful range even if an
 * older one fails, and stop on real rows matching the selected filter. */
export async function* activityPages(
  rpc: Provider,
  seal: SealPoolDeployment,
  head: Head,
  before: number,
  kind?: Filter,
) {
  const timeOf = timeAt(seal.chainId, head);
  let pages = 0;
  let found = 0;
  for await (const { from, logs } of logRanges(
    rpc,
    filter(seal),
    seal.deploymentBlock,
    before - 1,
    "backward",
  )) {
    const page = sealPoolActivity(logs, seal, timeOf);
    found += page.events.filter(
      (e) => !kind || kind === "all" || kind === e.kind,
    ).length;
    yield { ...page, from, head };
    pages++;
    if (found >= POOL_ACTIVITY_LIMIT) break;
    if (
      kind === undefined &&
      (pages >= MAX_INITIAL_PAGES ||
        (found > 0 && timeOf(from) <= head.timestamp * 1000 - DAY_MS))
    )
      break;
  }
}

export const poolTotals = (events: readonly PoolEvent[]) => {
  const totals = { deposit: 0, action: 0, withdraw: 0 };
  for (const event of events) totals[event.kind]++;
  return totals;
};

interface OlderActivity {
  more: boolean;
  loading: boolean;
  refused: boolean;
  /** Approximate time of the oldest block checked so far. */
  through?: number;
  load: (kind?: Filter) => void;
}

export interface PoolHistory {
  all: readonly PoolEvent[];
  totals: ReturnType<typeof poolTotals>;
  complete: boolean;
  status: "waiting" | "ready";
  older: OlderActivity;
  keys?: ReadonlyMap<string, PoolEventKeys>;
}

type Snapshot = { config: Config; read?: Read; older: OlderActivity };

/** A wallet view contains the public pool log from deployment, even for an account
 * created later. Without one, page back from the tip. No query identifies an account. */
export function usePoolHistory(
  config: Config,
  view: PoolView | undefined,
  enabled: boolean,
): PoolHistory {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  useEffect(() => {
    const seal = config.sealPool;
    if (!enabled || !seal) return;
    const rpc = accountRpc(config);
    let stopped = false;
    let loading = false;
    let refused = false;
    let read: Read | undefined;
    const show = () => {
      if (stopped) return;
      setSnapshot({
        config,
        read,
        older: {
          loading,
          refused,
          more: !!read && read.from > seal.deploymentBlock,
          through: read && timeAt(seal.chainId, read.head)(read.from),
          load,
        },
      });
    };
    const load = async (kind?: Filter) => {
      if (stopped || loading) return;
      loading = true;
      refused = false;
      show();
      try {
        const head = read?.head ?? (await rpc.getBlock("latest"));
        if (stopped) return;
        if (!head?.hash || head.number < seal.deploymentBlock)
          throw new Error("Missing pool head");
        for await (const page of activityPages(
          rpc,
          seal,
          { number: head.number, timestamp: head.timestamp, hash: head.hash },
          read?.from ?? head.number + 1,
          kind,
        )) {
          if (stopped) return;
          read = read ? append(read, page) : page;
          show();
        }
      } catch {
        refused = true;
      } finally {
        loading = false;
        show();
      }
    };
    let refreshing = false;
    const refresh = async () => {
      if (stopped || loading || refreshing) return;
      if (!read) return load();
      refreshing = true;
      try {
        const head = await rpc.getBlock("latest");
        if (stopped || !head?.hash || head.number <= read.head.number) return;
        const from = read.head.number + 1;
        const logs = [];
        for await (const page of logRanges(
          rpc,
          filter(seal),
          from,
          head.number,
        )) {
          if (stopped) return;
          logs.push(...page.logs);
        }
        const next = {
          number: head.number,
          timestamp: head.timestamp,
          hash: head.hash,
        };
        read = append(
          {
            ...sealPoolActivity(logs, seal, timeAt(seal.chainId, next)),
            head: next,
            from,
          },
          read,
        );
        show();
      } finally {
        refreshing = false;
      }
    };
    const tick = () => void refresh().catch(() => undefined);
    if (view) {
      read = {
        ...decodedPoolActivity(
          view.logs,
          seal,
          timeAt(seal.chainId, view.head),
        ),
        from: seal.deploymentBlock,
        head: view.head,
      };
      show();
      if (Date.now() - view.time * 1000 > REFRESH_MS) tick();
    } else void load();
    const timer = setInterval(tick, REFRESH_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [config, enabled, view]);

  const current = enabled && snapshot?.config === config ? snapshot : undefined;
  const read = current?.read;
  const events = read?.events;
  const totals = useMemo(() => poolTotals(events ?? []), [events]);
  return {
    all: events ?? [],
    keys: read?.keys,
    totals,
    complete: !!read && read.from === config.sealPool?.deploymentBlock,
    status: read ? "ready" : "waiting",
    older: current?.older ?? {
      more: false,
      loading: false,
      refused: false,
      load: () => {},
    },
  };
}
