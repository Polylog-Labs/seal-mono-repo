import { useEffect, useState } from "react";
import { readPublicMarket } from "../market/read-public-market";
import { currentStakingRate, type StakingRate } from "../steth-apr";

export function useStakingRate(enabled: boolean) {
  const [rate, setRate] = useState<StakingRate>();
  useEffect(() => {
    if (!enabled) return;
    let timer: number;
    let current: AbortController | undefined;
    async function update() {
      if (document.hidden || current) return;
      const controller = (current = new AbortController());
      const timeout = window.setTimeout(() => controller.abort(), 15_000);
      let next: StakingRate | undefined;
      try {
        const data = await readPublicMarket("staking", 1, controller.signal);
        if (!controller.signal.aborted) next = currentStakingRate(data.staking);
      } catch {
        // No fallback APR. An unavailable feed must not affect position exits.
      } finally {
        window.clearTimeout(timeout);
        if (current === controller) {
          current = undefined;
          window.clearTimeout(timer);
          timer = window.setTimeout(update, next ? 3_600_000 : 60_000);
          setRate((last) => next ?? currentStakingRate(last));
        }
      }
    }
    void update();
    document.addEventListener("visibilitychange", update);
    return () => {
      document.removeEventListener("visibilitychange", update);
      window.clearTimeout(timer);
      current?.abort();
      current = undefined;
    };
  }, [enabled]);
  return currentStakingRate(rate);
}
