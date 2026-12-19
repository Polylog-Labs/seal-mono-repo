import { readPublicMarket } from "../market/read-public-market";
import { useEffect, useState } from "react";
import type { PublicRate } from "../public-rates";
import type { Config } from "../types";
import { useOnlineStatus } from "../use-online-status";
import {
  parsePublicRates,
  savedPublicRates,
  savePublicRates,
  RATE_FRESH_AGE,
} from "./rate-cache";
export function usePreviewRates(config: Config) {
  const [snapshot, setSnapshot] = useState<{
    config: Config;
    rates: PublicRate[];
  }>(() => ({
    config,
    rates: savedPublicRates(config),
  }));
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const online = useOnlineStatus();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const tick = () => {
      if (document.visibilityState === "visible") setNow(Date.now());
    };
    const timer = setInterval(tick, 15_000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, []);
  useEffect(() => {
    if (!online) {
      setLoading(false);
      return;
    }
    let failures = 0;
    let active = true,
      running = false;
    let controller: AbortController | undefined;
    let refreshTimer: ReturnType<typeof setTimeout>;
    async function update() {
      if (running) return;
      running = true;
      controller = new AbortController();
      const timeout = setTimeout(() => controller?.abort(), 10000);
      setLoading(true);
      try {
        const data = await readPublicMarket(
          "rates",
          config.chainId,
          controller.signal,
        );
        const result = parsePublicRates(data.rates, config);
        if (!result.length) throw new Error("Rates unavailable");
        failures = 0;
        if (active)
          setSnapshot((previous) => {
            const saved =
              previous.config === config
                ? previous.rates
                : savedPublicRates(config);
            const next = parsePublicRates([...saved, ...result], config);
            savePublicRates(config, next);
            return { config, rates: next };
          });
      } catch {
        failures++;
        // Leave known rates visible; the render-time age transfer expires them.
      } finally {
        clearTimeout(timeout);
        running = false;
        if (active) {
          setNow(Date.now());
          setLoading(false);
          refreshTimer = setTimeout(
            () => {
              if (document.visibilityState === "visible") void update();
            },
            failures ? Math.min(180000, 60000 * failures) : 180000,
          );
        }
      }
    }
    const visible = () => {
      if (document.visibilityState === "visible") {
        clearTimeout(refreshTimer);
        void update();
      }
    };
    void update();
    document.addEventListener("visibilitychange", visible);
    return () => {
      active = false;
      controller?.abort();
      clearTimeout(refreshTimer);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [config, attempt, online]);
  const rates = parsePublicRates(
    snapshot.config === config ? snapshot.rates : savedPublicRates(config),
    config,
    now,
  );
  const stale = rates.some((rate) => now - rate.fetchedAt >= RATE_FRESH_AGE);
  return {
    // SEAL takes no fee on yield: each rate is Aave's own. ETH earns in the WETH reserve.
    rates: rates.flatMap((rate) =>
      rate.symbol === "WETH" && !rates.some(({ symbol }) => symbol === "ETH")
        ? [{ ...rate, symbol: "ETH" as const }, rate]
        : [rate],
    ),
    loading,
    stale,
    now,
    online,
    retry: () => setAttempt((value) => value + 1),
  };
}
