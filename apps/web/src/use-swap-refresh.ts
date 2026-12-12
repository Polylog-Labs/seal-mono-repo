import { useEffect, useRef, useState } from "react";
import { SWAP_QUOTE_REFRESH_MS } from "./slippage";

/** Refresh idle reviews, never a transaction being proved or submitted. */
export function useSwapRefresh(
  enabled: boolean,
  refreshing: boolean,
  refresh: () => void,
) {
  const callback = useRef(refresh);
  callback.current = refresh;
  const [seconds, setSeconds] = useState(SWAP_QUOTE_REFRESH_MS / 1000);
  useEffect(() => {
    setSeconds(SWAP_QUOTE_REFRESH_MS / 1000);
    if (!enabled || refreshing) return;
    const deadline = Date.now() + SWAP_QUOTE_REFRESH_MS;
    const tick = setInterval(() => {
      setSeconds(Math.max(0, Math.ceil((deadline - Date.now()) / 1000)));
    }, 1000);
    const timer = setTimeout(() => callback.current(), SWAP_QUOTE_REFRESH_MS);
    return () => {
      clearInterval(tick);
      clearTimeout(timer);
    };
  }, [enabled, refreshing]);
  return seconds;
}
