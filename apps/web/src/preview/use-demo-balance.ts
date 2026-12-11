import { useEffect, useLayoutEffect, useState } from "react";
import { SimulatedBalanceDisplay, type BalanceQuote } from "../balance-display";
import {
  demoAccrualKey,
  readDemoAccrual,
  followedDemoAccrual,
  saveDemoAccrual,
} from "./accrual-cache";

/** Only principal, rate, reset and cross-tab changes replace the saved anchor. */
export function useDemoBalance(
  scope: string,
  quote: Omit<BalanceQuote, "apr"> & { apr?: number },
) {
  const { balance, apr, fetchedAt, holdingsKey } = quote;
  const initial = () => {
    const anchor = readDemoAccrual(scope, { ...quote, apr: apr ?? 0 });
    return new SimulatedBalanceDisplay(anchor, anchor.value);
  };
  const [model, setModel] = useState(initial);
  useLayoutEffect(() => {
    const saved = model.snapshot();
    if (
      saved.balance !== balance ||
      saved.holdingsKey !== holdingsKey ||
      (apr !== undefined && saved.apr !== apr)
    )
      model.update(
        { balance, apr: apr ?? saved.apr, fetchedAt, holdingsKey },
        Math.max(Date.now(), saved.fetchedAt),
      );
    saveDemoAccrual(scope, model.snapshot());
  }, [scope, model, balance, apr, fetchedAt, holdingsKey]);
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key !== demoAccrualKey(scope)) return;
      // Another tab's figure for these holdings at this rate: follow it. Any other (an older tab,
      // a reset there, rates read at another time) isn't this figure's: starting over from it
      // would make the figure fall back, and its own save would do the same to that tab.
      const saved = followedDemoAccrual(scope, {
        ...quote,
        apr: apr ?? model.snapshot().apr,
      });
      if (saved) setModel(new SimulatedBalanceDisplay(saved, saved.value));
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [scope, model, balance, apr, fetchedAt, holdingsKey]);
  return model;
}
