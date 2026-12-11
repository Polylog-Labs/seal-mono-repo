import { useCallback, useState } from "react";

const KEY = "seal:swap-earn-yield";

/**
 * Whether swaps receive the yield-bearing (Aave) version of what they buy.
 * On by default: assets should be earning. Remembered per browser.
 */
export function useEarnOnSwap(): [boolean, (earn: boolean) => void] {
  const [earn, setEarn] = useState(() => {
    try {
      return localStorage.getItem(KEY) !== "off";
    } catch {
      return true;
    }
  });
  const update = useCallback((next: boolean) => {
    setEarn(next);
    try {
      localStorage.setItem(KEY, next ? "on" : "off");
    } catch {
      /* A preference only; the default still applies. */
    }
  }, []);
  return [earn, update];
}
