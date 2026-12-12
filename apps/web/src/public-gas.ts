import { readPublicMarket } from "./market/read-public-market";
import { useEffect, useState } from "react";
import {
  actionBenchmark,
  actionBenchmarks,
  type BenchmarkAction,
} from "../../shared/action-gas";
import { fetchUsdPrices } from "./prices";

export interface PublicGas {
  chainId: number;
  fetchedAt: number;
  blockNumber: number;
  gasPriceWei: string;
  baseFeeWei: string;
  priorityFeeWei: string;
  costs: Record<
    string,
    {
      executionWei: string;
      l1DataWei: string;
      operatorWei: string;
      totalWei: string;
    }
  >;
}
export const GAS_FRESH_AGE = 60_000;
export const GAS_MAX_AGE = 300_000;
export function parsePublicGas(
  value: unknown,
  chainId: number,
  now = Date.now(),
): PublicGas | undefined {
  try {
    const gas = value as PublicGas;
    const uint = (v: unknown): v is string =>
      typeof v === "string" && /^(0|[1-9][0-9]{0,29})$/.test(v);
    if (
      ![1, 8453].includes(chainId) ||
      !gas ||
      gas.chainId !== chainId ||
      !Number.isSafeInteger(gas.fetchedAt) ||
      gas.fetchedAt > now + 30_000 ||
      now - gas.fetchedAt >= GAS_MAX_AGE ||
      !Number.isSafeInteger(gas.blockNumber) ||
      gas.blockNumber <= 0 ||
      !uint(gas.gasPriceWei) ||
      BigInt(gas.gasPriceWei) === 0n ||
      !uint(gas.baseFeeWei) ||
      !uint(gas.priorityFeeWei) ||
      BigInt(gas.baseFeeWei) + BigInt(gas.priorityFeeWei) !==
        BigInt(gas.gasPriceWei)
    )
      return;
    for (const row of actionBenchmarks.filter(
      (row) => row.chainId === chainId,
    )) {
      const cost = gas.costs[row.id];
      if (
        !cost ||
        !Object.values(cost).every(uint) ||
        !uint(cost.totalWei) ||
        BigInt(cost.totalWei) !==
          BigInt(cost.executionWei) +
            BigInt(cost.l1DataWei) +
            BigInt(cost.operatorWei) ||
        BigInt(cost.executionWei) !==
          BigInt(
            actionBenchmark(
              chainId,
              row.action as BenchmarkAction,
              row.token,
              row.to,
            )!.gas,
          ) *
            BigInt(gas.gasPriceWei) ||
        (chainId === 1 && (cost.l1DataWei !== "0" || cost.operatorWei !== "0"))
      )
        return;
    }
    return gas;
  } catch {
    return;
  }
}
type Snapshot = { gas?: PublicGas; eth?: { usd: number; updatedAt: number } };
const cache = new Map<number, Snapshot>();
const pending = new Map<number, Promise<Snapshot>>();
const nextAttempt = new Map<number, number>();
async function fetchGas(chainId: number): Promise<Snapshot> {
  if (pending.has(chainId)) return pending.get(chainId)!;
  if (Date.now() < (nextAttempt.get(chainId) ?? 0))
    return cache.get(chainId) ?? {};
  const request = (async () => {
    const snapshot = { ...cache.get(chainId) };
    const results = await Promise.allSettled([
      readPublicMarket("gas", chainId, AbortSignal.timeout(10_000)).then(
        (data) => parsePublicGas(data.gas, chainId),
      ),
      fetchUsdPrices(chainId),
    ]);
    if (results[0].status === "fulfilled" && results[0].value)
      snapshot.gas = results[0].value;
    if (results[1].status === "fulfilled" && results[1].value.WETH)
      snapshot.eth = results[1].value.WETH;
    cache.set(chainId, snapshot);
    nextAttempt.set(chainId, Date.now() + GAS_FRESH_AGE);
    return snapshot;
  })().finally(() => pending.delete(chainId));
  pending.set(chainId, request);
  return request;
}
export function usePublicGas(chainId: number) {
  const [snapshot, setSnapshot] = useState<Snapshot>(
    () => cache.get(chainId) ?? {},
  );
  const [now, setNow] = useState(Date.now);
  const [loading, setLoading] = useState(!snapshot.gas);
  useEffect(() => {
    let active = true;
    async function refresh() {
      if (document.visibilityState === "hidden") return;
      const result = await fetchGas(chainId);
      if (active) {
        setSnapshot(result);
        setLoading(false);
        setNow(Date.now());
      }
    }
    void refresh();
    const timer = setInterval(refresh, 15_000);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("online", refresh);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("online", refresh);
    };
  }, [chainId]);
  const gas = parsePublicGas(snapshot.gas, chainId, now);
  const ethUsd =
    snapshot.eth &&
    now - snapshot.eth.updatedAt < GAS_MAX_AGE &&
    snapshot.eth.updatedAt <= now + 30_000
      ? snapshot.eth.usd
      : undefined;
  return {
    gas,
    ethUsd,
    loading,
    stale: Boolean(gas && now - gas.fetchedAt >= GAS_FRESH_AGE),
  };
}
