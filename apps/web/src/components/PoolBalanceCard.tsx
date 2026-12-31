import { useEffect, useReducer, useState } from "react";
import { plural, say, t } from "../../../shared/i18n/core";
import type { TokenSymbol } from "../assets";
import { PRICE_FRESH_AGE, type UsdPrices } from "../market-data";
import { networkName } from "../network";
import { useRefreshWhenStale } from "../portfolio-valuation";
import { valuePortfolio } from "../prices";
import type { Config } from "../types";
import type { PositionMarkets } from "../use-position-markets";
import { BalanceCard } from "./BalanceCard";

type PoolBalance = {
  totalUsd: number;
  apr?: number;
  fetchedAt: number;
  /** Oldest rate in the weighted APR. Older snapshots only dated the total. */
  rateAt?: number;
};

/** Public totals only. No account balances or addresses enter this cache. */
function savedBalance(key: string): PoolBalance | undefined {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "null");
    if (
      saved &&
      Number.isFinite(saved.totalUsd) &&
      saved.totalUsd >= 0 &&
      saved.totalUsd <= Number.MAX_SAFE_INTEGER &&
      (saved.apr === undefined ||
        (Number.isFinite(saved.apr) && saved.apr >= 0)) &&
      Number.isSafeInteger(saved.fetchedAt) &&
      saved.fetchedAt > 0 &&
      (saved.rateAt === undefined ||
        (Number.isSafeInteger(saved.rateAt) &&
          saved.rateAt >= 0 &&
          saved.rateAt <= saved.fetchedAt)) &&
      saved.fetchedAt <= Date.now() + 30_000
    )
      return saved;
  } catch {
    // Storage is optional.
  }
}

/** Mounted only on the Pool page, once per deployment. */
export function PoolBalanceCard({
  config,
  assetCount,
  markets,
  prices,
  refreshPrices,
}: {
  config: Config;
  assetCount: number;
  markets: PositionMarkets;
  prices: UsdPrices;
  refreshPrices: () => void;
}) {
  const key = `seal:public-pool-balance:v1:${config.chainId}:${config.pool.toLowerCase()}`;
  const [last, setLast] = useState(() => savedBalance(key));
  const now = Date.now();
  const { fetchedAt } = markets;
  let rateAt = fetchedAt;
  const pooled = valuePortfolio(
    config.walletDeployment!.positions.map((position) => {
      const vault = markets.vaults[position.id];
      // A failed rate read can leave an older rate beside new vault assets.
      if (vault?.assets && position.mode === "aave")
        rateAt = Math.min(rateAt, vault.rateAt ?? 0);
      return {
        token: {
          symbol: position.symbol as TokenSymbol,
          decimals: position.decimals,
          mode: position.mode,
        },
        balance: vault?.assets ?? 0n,
        apr: vault?.apr ?? null,
        feeBPS: vault?.feeBPS ?? 0,
      };
    }),
    prices,
    now,
  );
  // Inventory has its own retry loop. Refresh only the selected price source here, even
  // with no account open, and only for quotes needed by a nonempty vault.
  useRefreshWhenStale(
    !pooled.complete
      ? 0
      : pooled.assets.length
        ? Math.min(
            ...pooled.assets.map(({ symbol }) => prices[symbol]!.updatedAt),
          ) + PRICE_FRESH_AGE
        : undefined,
    refreshPrices,
  );

  // A missing vault or price would give a partial sum. Never replace the last whole
  // balance with it. A successfully read empty pool really is $0.
  const totalUsd =
    markets.poolComplete && now - fetchedAt < PRICE_FRESH_AGE && pooled.complete
      ? pooled.totalUsd
      : undefined;
  const apr =
    pooled.ratesComplete && now - rateAt < PRICE_FRESH_AGE
      ? pooled.weightedApr
      : undefined;
  useEffect(() => {
    if (totalUsd === undefined) return;
    const next = { totalUsd, apr, fetchedAt, rateAt };
    setLast(next);
    try {
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      // Keep the last read in memory when browser storage is blocked.
    }
  }, [key, totalUsd, apr, fetchedAt, rateAt]);

  const live = totalUsd !== undefined;
  const shown = live ? { totalUsd, apr, fetchedAt, rateAt } : last;
  // Keep estimating from the last whole read at its own rate during a reload or retry.
  // Stop when that read ages out, even if the next RPC request is still pending.
  const expiresAt = (shown?.rateAt ?? shown?.fetchedAt ?? 0) + PRICE_FRESH_AGE;
  const expired = now >= expiresAt;
  const [, checkAge] = useReducer((tick: number) => tick + 1, 0);
  useEffect(() => {
    if (expired) return;
    const timer = setTimeout(checkAge, Math.max(0, expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [expired, expiresAt]);
  const network = say(networkName(config));
  return (
    <BalanceCard
      pool
      interactiveHighlight
      testnet={![1, 8453].includes(config.fork?.chainId ?? config.chainId)}
      balance={shown?.totalUsd ?? 0}
      balanceLabel={t("Vault assets · Reference USD")}
      apr={shown?.apr}
      holdingsKey={key}
      fetchedAt={shown?.fetchedAt ?? 0}
      assetLabel={plural(assetCount, "# asset", "# assets")}
      status={
        live
          ? t("{network} · Live vault balances", { network })
          : t("{network} · Saved balance", { network })
      }
      sync={
        live && apr !== undefined && rateAt === fetchedAt ? "synced" : "syncing"
      }
      paused={expired}
      loading={!shown}
      ratesLoading={shown?.apr === undefined}
    />
  );
}
