import { useCallback, useEffect, useState } from "react";

// Sandbox display values only. Never import into live account accounting.

/** The shortest sandbox sync: long enough to see the balance creep before it rolls. */
export const DEMO_SYNC_MS = 1200;
export const demoSeenKey = (scope: string) => `seal:preview-seen:v1:${scope}`;

function readSeenAt(scope: string, now: number) {
  try {
    const seenAt = Number(localStorage.getItem(demoSeenKey(scope)));
    return Number.isSafeInteger(seenAt) && seenAt > 0
      ? Math.min(seenAt, now)
      : undefined;
  } catch {
    return undefined;
  }
}

function saveSeenAt(scope: string) {
  try {
    localStorage.setItem(demoSeenKey(scope), String(Date.now()));
  } catch {
    /* Storage can be disabled or full. */
  }
}

/**
 * The sandbox has no chain to read, so each visit stands in a sync for its overview, and the
 * balance arrives as a real account's does (balance-motion.ts): the figure as this device last
 * showed it, creeping under the Syncing badge, then rolling to today's figure with the earnings
 * since. `syncing` holds for `DEMO_SYNC_MS` and until the rates have loaded, once per visit;
 * `seenAt` is when the balance was last on screen here (undefined on a first visit).
 */
export function useDemoSync(scope: string, ratesLoading: boolean) {
  const [startedAt, setStartedAt] = useState(() => Date.now());
  const [seenAt] = useState(() => readSeenAt(scope, startedAt));
  const [synced, setSynced] = useState(false);
  // A sync asked for (a pull on the Overview): the figures go back to their loading state.
  const [forced, setForced] = useState(false);
  useEffect(() => {
    if (synced || ratesLoading) return;
    const timer = setTimeout(
      () => setSynced(true),
      Math.max(0, startedAt + DEMO_SYNC_MS - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [synced, ratesLoading, startedAt]);
  useEffect(() => {
    if (!synced) return;
    // Seen from now on: the next visit rolls from where this one leaves off.
    const seen = () => saveSeenAt(scope);
    const hidden = () => {
      if (document.visibilityState === "hidden") seen();
    };
    seen();
    window.addEventListener("pagehide", seen);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      seen();
      window.removeEventListener("pagehide", seen);
      document.removeEventListener("visibilitychange", hidden);
    };
  }, [scope, synced]);
  /** Syncs again, as a visit does, with the figures loading until it ends. */
  const resync = useCallback(
    () =>
      new Promise<void>((resolve) => {
        setForced(true);
        setSynced(false);
        setStartedAt(Date.now());
        setTimeout(resolve, DEMO_SYNC_MS);
      }),
    [],
  );
  useEffect(() => {
    if (synced) setForced(false);
  }, [synced]);
  return { syncing: !synced, loading: forced && !synced, seenAt, resync };
}
