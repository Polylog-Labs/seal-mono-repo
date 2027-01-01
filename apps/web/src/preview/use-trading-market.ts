import { useEffect, useState } from "react";
import type { JsonRpcProvider } from "ethers";
import {
  ethereumMarketFallback,
  marginNetwork,
} from "../../../shared/margin-markets";
import type { MarginMarket } from "../margin/quotes";
import type { Config } from "../types";
import { normalizeRpcUrl, rpcPreferenceKey } from "../rpc-preferences";

/** The sandbox reads only public chain data. It never connects a signer. */
export function useTradingMarket(config: Config, enabled: boolean) {
  const [market, setMarket] = useState<MarginMarket>();
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const refresh = () => setRevision((i) => i + 1);
  useEffect(() => {
    const network = marginNetwork(config.chainId);
    if (!enabled || !network || !config.preview) {
      setMarket(undefined);
      setFailed(false);
      return;
    }
    let custom: string | null = null;
    try {
      custom = localStorage.getItem(rpcPreferenceKey(config));
    } catch {
      /* Storage disabled. */
    }
    const urls = custom
      ? [custom]
      : [
          ...new Set([
            config.rpcUrl,
            config.chainId === 8453
              ? "https://mainnet.base.org"
              : ethereumMarketFallback,
          ]),
        ];
    let providers: JsonRpcProvider[] | undefined;
    let active = true;
    let reading = false;
    const assets = config.tokens.filter((t) => t.symbol !== "ETH");
    async function update() {
      if (reading || document.hidden || !active) return;
      reading = true;
      setLoading(true);
      try {
        // Preserve the lightweight preview entry when no position is open.
        const [{ FetchRequest, JsonRpcProvider, getAddress }, { readMarket }] =
          await Promise.all([import("ethers"), import("../margin/market")]);
        if (!active) return;
        providers ??= urls.flatMap((url) => {
          try {
            const req = Object.assign(
              new FetchRequest(normalizeRpcUrl(url, config)),
              { timeout: 8_000 },
            );
            return [
              new JsonRpcProvider(req, config.chainId, {
                staticNetwork: true,
                batchMaxCount: 1,
              }),
            ];
          } catch {
            return [];
          }
        });
        for (const rpc of providers) {
          try {
            const [chain, head] = await Promise.all([
              rpc.send("eth_chainId", []),
              rpc.getBlockNumber(),
            ]);
            if (!active) return;
            if (BigInt(chain) !== BigInt(config.chainId)) continue;
            const next = await readMarket(rpc, network!, head - 2);
            if (!active) return;
            const age = Date.now() / 1000 - next.time;
            if (age > 300 || age < -30) continue;
            for (const token of assets) {
              const r = next.reserves[token.symbol];
              if (
                !r ||
                r.address !== getAddress(token.address) ||
                r.decimals !== token.decimals
              )
                throw new Error("Missing Aave reserve.");
              r.settlement = true;
            }
            setMarket(next);
            setFailed(false);
            return;
          } catch {
            if (!active) return;
          }
        }
        setFailed(true);
      } catch {
        if (active) setFailed(true);
      } finally {
        reading = false;
        if (active) setLoading(false);
      }
    }
    void update();
    const timer = window.setInterval(update, 45_000);
    document.addEventListener("visibilitychange", update);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
      for (const rpc of providers ?? []) rpc.destroy();
    };
  }, [config, revision, enabled]);
  return { market, failed, loading, refresh };
}
