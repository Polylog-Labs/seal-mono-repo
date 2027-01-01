import { useEffect, useMemo, useState } from "react";
import type { DeskAccount, Snapshot } from "./desk";
import type { OpeningHistory } from "./openings";

type BookState = {
  scope: OpeningHistory;
  data?: Snapshot;
  failed: boolean;
  loading: boolean;
};

const refreshMs = 45_000;

/** Carry checked rows across navigation for at most one polling interval.
 * Only Overview can read this copy. Trading always loads its own book. */
const recent = new WeakMap<OpeningHistory, { data: Snapshot; until: number }>();
function recentOverview(scope: OpeningHistory) {
  const saved = recent.get(scope);
  if (saved && performance.now() < saved.until) return saved.data;
}

/** A lock, wallet switch or deployment change discards both the public
 * history and the in-memory Overview for this owner. */
export function useMarginHistory({ config, marginKey, address }: DeskAccount) {
  // Relayer discovery replaces config while this screen loads. It changes
  // sponsorship, but none of these reads.
  return useMemo<OpeningHistory>(
    () => new Map(),
    [
      config.deploymentId,
      config.sealPool,
      config.chainId,
      config.local,
      config.fork,
      config.rpcUrl,
      config.rpcFallbacks,
      config.rpcPolicy,
      marginKey,
      address,
    ],
  );
}

export function useMarginBook(
  { config, wallet, marginKey, address }: DeskAccount,
  scope: OpeningHistory,
  view?: "desk" | "overview",
) {
  const [book, setBook] = useState<BookState>();
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision((n) => n + 1);
  useEffect(() => {
    if (!view) {
      setBook(undefined);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    async function load() {
      const until = performance.now() + refreshMs;
      const initial = view === "overview" ? recentOverview(scope) : undefined;
      setBook((last) =>
        last?.scope === scope
          ? { ...last, loading: true }
          : { scope, data: initial, failed: false, loading: true },
      );
      try {
        const { readDesk } = await import("./desk");
        signal.throwIfAborted();
        const data = await readDesk(
          { config, wallet, marginKey, address },
          signal,
          scope,
          (next) => {
            if (signal.aborted) return;
            if (next.incomplete) recent.delete(scope);
            else if (!next.checkingPositions) {
              if (!next.positions.length) recent.delete(scope);
              else
                recent.set(scope, {
                  data: { ...next, sources: [], fees: {} },
                  until,
                });
            }
            // Keep a populated ticket mounted until its replacement has arrived.
            setBook((last) =>
              last?.scope === scope &&
              last.data &&
              !last.data.checkingPositions &&
              (view === "desk" || !next.incomplete) &&
              (next.checkingPositions ||
                last.data.sources.length > next.sources.length)
                ? last
                : { scope, data: next, loading: true, failed: false },
            );
          },
          view,
        );
        if (!signal.aborted) {
          if (!data) recent.delete(scope);
          setBook({ scope, data, failed: false, loading: false });
        }
      } catch {
        if (!signal.aborted) {
          recent.delete(scope);
          setBook((last) => ({
            scope,
            data: last?.scope === scope ? last.data : undefined,
            failed: true,
            loading: false,
          }));
        }
      } finally {
        if (!signal.aborted)
          timer = window.setTimeout(() => {
            if (!document.hidden) void load();
          }, refreshMs);
      }
    }
    const visible = () => {
      if (!document.hidden) refresh();
    };
    document.addEventListener("visibilitychange", visible);
    void load();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [scope, view, wallet, revision]);
  // Never paint even a single frame of the previous owner's data.
  const current = view && book?.scope === scope ? book : undefined;
  return {
    data: current
      ? current.data
      : view === "overview"
        ? recentOverview(scope)
        : undefined,
    failed: !!current?.failed,
    loading: current?.loading ?? !!view,
    refresh,
    afterTrade() {
      recent.delete(scope);
      refresh();
    },
  };
}
