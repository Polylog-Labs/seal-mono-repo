import { useEffect } from "react";

/**
 * While `enabled` (a page that proves is open), load the prover once the page has loaded and is
 * idle: in a worker (`warmStarkProver`), so a proof starts on a warm runtime, and the helpers on
 * this thread (`loadHelpers`, which an open account has already loaded). Skipped on a metered or
 * slow connection: the proof loads the runtime itself.
 */
export function useProofWarmup(enabled: boolean) {
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let idle: number | undefined;
    let timer: number | undefined;
    let release: (() => void) | undefined;
    const start = () => {
      idle = timer = undefined;
      if (document.hidden || cancelled || release) return;
      void import("./stark-prover")
        .then(({ loadHelpers, warmStarkProver }) => {
          if (cancelled || release) return;
          release = warmStarkProver();
          return loadHelpers();
        })
        .catch(() => {}); // Optional: the proof loads the runtime itself.
    };
    const schedule = () => {
      const connection = (
        navigator as Navigator & {
          connection?: {
            saveData?: boolean;
            type?: string;
            effectiveType?: string;
          };
        }
      ).connection;
      if (
        release ||
        idle !== undefined ||
        timer !== undefined ||
        document.readyState !== "complete" ||
        document.hidden ||
        connection?.saveData ||
        connection?.type === "cellular" ||
        ["slow-2g", "2g"].includes(connection?.effectiveType ?? "")
      )
        return;
      if (typeof window.requestIdleCallback === "function")
        idle = window.requestIdleCallback(start, { timeout: 2000 });
      else timer = window.setTimeout(start, 500);
    };
    window.addEventListener("load", schedule);
    document.addEventListener("visibilitychange", schedule);
    schedule();
    return () => {
      cancelled = true;
      release?.();
      if (idle !== undefined) window.cancelIdleCallback(idle);
      if (timer !== undefined) window.clearTimeout(timer);
      window.removeEventListener("load", schedule);
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [enabled]);
}
