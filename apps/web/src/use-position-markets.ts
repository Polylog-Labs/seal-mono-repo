import { useCallback, useEffect, useRef, useState } from "react";
import { sealPositionAssets } from "./vault-math";
import type { Config } from "./types";
import { accountRpc } from "./rpc";
import { readYieldApr } from "./yield-rates";
import { PRICE_SAVED_AGE, oneReadAtATime } from "./market-data";

/** A vault's rate as last read (`rateAt`, null while never read), and its pool total. */
export type VaultMarket = {
  apr: number | null;
  feeBPS: number;
  rateAt?: number;
  assets?: bigint;
};
export type PositionMarkets = {
  vaults: Record<string, VaultMarket>;
  fetchedAt: number;
  /** Every vault's assets came from the same successful read. */
  poolComplete?: boolean;
};
const empty: PositionMarkets = { vaults: {}, fetchedAt: 0 };
/** After a failed read, the next one comes sooner: 5 s, doubling to the usual minute. */
export const marketRetryDelay = (failures: number) =>
  failures ? Math.min(60_000, 5_000 * 2 ** (failures - 1)) : 60_000;

/**
 * Each vault's last rate read, kept when a later read fails: the valuation says when a rate is
 * too old to count as current. Public data only (every position's rate, held or not), saved per
 * deployment so a reload has rates (up to PRICE_SAVED_AGE) before the chain answers.
 */
const memory = new WeakMap<Config, PositionMarkets>();
const ratesKey = (config: Config) =>
  `seal:public-vault-rates:v1:${config.chainId}:${config.pool.toLowerCase()}`;
export function savedVaultRates(
  config: Config,
  now = Date.now(),
): PositionMarkets {
  try {
    const saved = JSON.parse(localStorage.getItem(ratesKey(config)) || "{}");
    const vaults: Record<string, VaultMarket> = {};
    for (const position of config.walletDeployment?.positions ?? []) {
      const rate = saved?.[position.id.toLowerCase()];
      if (
        rate &&
        typeof rate.apr === "number" &&
        Number.isFinite(rate.apr) &&
        rate.apr >= 0 &&
        Number.isFinite(rate.at) &&
        rate.at <= now + 30_000 &&
        now - rate.at < PRICE_SAVED_AGE
      )
        vaults[position.id] = { apr: rate.apr, feeBPS: 0, rateAt: rate.at };
    }
    return { vaults, fetchedAt: 0 };
  } catch {
    return empty;
  }
}
function saveVaultRates(config: Config, vaults: Record<string, VaultMarket>) {
  const rates: Record<string, { apr: number; at: number }> = {};
  for (const [id, vault] of Object.entries(vaults))
    if (vault.apr !== null && vault.rateAt)
      rates[id.toLowerCase()] = { apr: vault.apr, at: vault.rateAt };
  try {
    localStorage.setItem(ratesKey(config), JSON.stringify(rates));
  } catch {
    /* Optional public cache. */
  }
}
const known = (config: Config) => memory.get(config) ?? savedVaultRates(config);

/** `previous` with this read's answers: a rate or total that failed to read keeps its last value. */
export function mergeMarkets(
  previous: PositionMarkets,
  read: Record<string, VaultMarket>,
  fetchedAt: number,
): PositionMarkets {
  const vaults: Record<string, VaultMarket> = { ...previous.vaults };
  for (const [id, next] of Object.entries(read)) {
    const last = previous.vaults[id];
    vaults[id] = {
      feeBPS: next.feeBPS,
      ...(next.apr !== null
        ? { apr: next.apr, rateAt: fetchedAt }
        : { apr: last?.apr ?? null, rateAt: last?.rateAt }),
      assets: next.assets ?? last?.assets,
    };
  }
  return {
    vaults,
    fetchedAt,
    poolComplete:
      Object.keys(read).length > 0 &&
      Object.values(read).every((vault) => vault.assets !== undefined),
  };
}

export function usePositionMarkets(
  config: Config,
  enabled: boolean,
  readPool: boolean,
) {
  const [snapshot, setSnapshot] = useState<{
    config: Config;
    markets: PositionMarkets;
  }>(() => ({ config, markets: known(config) }));
  const refresher = useRef<() => void>(() => {});
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    let failures = 0;
    setSnapshot((current) =>
      current.config === config ? current : { config, markets: known(config) },
    );
    async function read() {
      clearTimeout(timer);
      let failed = false;
      try {
        const provider = accountRpc(config);
        if ((await provider.getNetwork()).chainId !== BigInt(config.chainId))
          throw new Error("Wrong market network");
        // Two blocks behind the head: a deposit shows within half a minute,
        // and a load-balanced endpoint a block or two behind can still answer.
        // ("safe" lagged 7 to 13 minutes, long enough to look like a missing deposit.)
        const head = await provider.getBlockNumber();
        if (head < config.walletDeployment!.fromBlock)
          throw new Error("Position deployment has not been reached");
        const blockTag = Math.max(config.walletDeployment!.fromBlock, head - 2);
        const tokens = new Map(
          config.tokens.map((token) => [token.address.toLowerCase(), token]),
        );
        const values = await Promise.all(
          config.walletDeployment!.positions.map(async (position) => {
            const token = tokens.get(position.underlying.toLowerCase())!;
            // The pool takes no fee on yield, so a position earns the vault's whole rate.
            const [rate, total] = await Promise.allSettled([
              readYieldApr(
                provider,
                config,
                { ...token, vault: position.id, mode: position.mode },
                blockTag,
              ),
              readPool
                ? sealPositionAssets(
                    provider,
                    config.pool,
                    position.id,
                    blockTag,
                  )
                : undefined,
            ]);
            const apr =
              rate.status === "fulfilled" &&
              rate.value !== null &&
              Number.isFinite(rate.value) &&
              rate.value >= 0
                ? rate.value
                : null;
            if (apr === null) failed = true;
            return [
              position.id,
              {
                apr,
                feeBPS: 0,
                assets: total.status === "fulfilled" ? total.value : undefined,
              },
            ] as const;
          }),
        );
        if (!active) return;
        const next = mergeMarkets(
          known(config),
          Object.fromEntries(values),
          Date.now(),
        );
        if (readPool && !next.poolComplete) failed = true;
        memory.set(config, next);
        saveVaultRates(config, next.vaults);
        setSnapshot({ config, markets: next });
      } catch {
        // The rows can keep their last values, but an old inventory isn't a new pool total.
        failed = true;
        if (active && readPool) {
          const markets = { ...known(config), poolComplete: false };
          memory.set(config, markets);
          setSnapshot({ config, markets });
        }
      } finally {
        failures = failed ? failures + 1 : 0;
        if (active) timer = setTimeout(refresh, marketRetryDelay(failures));
      }
    }
    const refresh = oneReadAtATime(async () => {
      if (active) await read();
    });
    refresher.current = refresh;
    refresh();
    return () => {
      active = false;
      refresher.current = () => {};
      clearTimeout(timer);
    };
  }, [config, enabled, readPool]);
  /** Reads the rates again now (an aged rate or price is on screen). */
  const refresh = useCallback(() => refresher.current(), []);
  const markets = snapshot.config === config ? snapshot.markets : known(config);
  return { ...markets, refresh };
}
