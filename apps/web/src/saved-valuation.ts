import { useCallback, useEffect, useRef, useState } from "react";
import {
  fromSavedValuation,
  toSavedValuation,
  valuationWriteDue,
  type SavedValuation,
  type ValuationPosition,
} from "./account-valuation";
import type { CompleteValuation } from "./portfolio-valuation";
import { saveVault } from "./storage";
import type { Session } from "./types";

type Deployment = { chainId: number; deploymentId: string };
/** How long a write on lock waits before the lock goes ahead regardless. */
const FLUSH_WAIT_MS = 1_500;

/** The same figures, prices and balances: not worth a render. */
const sameValuation = (a: CompleteValuation, b: CompleteValuation) =>
  a.account === b.account &&
  Math.round(a.totalUsd * 100) === Math.round(b.totalUsd * 100) &&
  a.weightedApr === b.weightedApr &&
  JSON.stringify(Object.entries(a.quotes).map(([s, q]) => [s, q?.usd])) ===
    JSON.stringify(Object.entries(b.quotes).map(([s, q]) => [s, q?.usd])) &&
  JSON.stringify(a.rates) === JSON.stringify(b.rates) &&
  Object.entries(a.amounts ?? {}).join() ===
    Object.entries(b.amounts ?? {}).join();

/**
 * The open account's last valuation for `portfolioValuation`'s `last`: the newest live valuation
 * of this visit or the value stored in the account file (`vault.lastValuation`).
 * `remember` takes each live valuation of the balances on screen and writes it to the account file
 * when `valuationWriteDue` says so; `flush` writes a pending one at once (before a lock, when the
 * page is hidden). `canWrite` holds writes back while an action runs.
 */
export function useLastValuation({
  session,
  account,
  deployment,
  positions,
  canWrite = () => true,
}: {
  session: Session | undefined;
  account: string;
  deployment: Deployment;
  positions: readonly ValuationPosition[];
  canWrite?: () => boolean;
}) {
  const [memory, setMemory] = useState<CompleteValuation>();
  const [, rendered] = useState(0);
  const live = useRef({ session, account, deployment, positions, canWrite });
  useEffect(() => {
    live.current = { session, account, deployment, positions, canWrite };
  });
  /** The newest live valuation the account file is due to keep, not written yet. */
  const pending = useRef<SavedValuation | undefined>(undefined);

  const write = useCallback(async (next: SavedValuation) => {
    const { session } = live.current;
    if (!session || session.locked) return;
    session.vault.lastValuation = next;
    if (pending.current === next) pending.current = undefined;
    try {
      await saveVault(session);
    } catch {
      /* Display only: the next live valuation tries again. */
    }
    rendered((n) => n + 1);
  }, []);

  useEffect(() => {
    setMemory(undefined);
    pending.current = undefined;
  }, [account]);

  const remember = useCallback(
    (valuation: CompleteValuation | undefined) => {
      const { session, account, deployment, positions, canWrite } =
        live.current;
      if (!valuation || !session || valuation.account !== account) return;
      setMemory((current) =>
        current && sameValuation(current, valuation) ? current : valuation,
      );
      const next = toSavedValuation(valuation, positions, deployment);
      if (!valuationWriteDue(session.vault.lastValuation, next)) {
        pending.current = undefined;
        return;
      }
      pending.current = next;
      if (canWrite()) void write(next);
      else retryWhenFree();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [write],
  );

  /** A write held back while an action ran goes as soon as it ends (checked each second). */
  const retry = useRef<ReturnType<typeof setTimeout>>(undefined);
  function retryWhenFree() {
    if (retry.current) return;
    retry.current = setTimeout(() => {
      retry.current = undefined;
      const next = pending.current;
      if (!next) return;
      if (live.current.canWrite()) void write(next);
      else retryWhenFree();
    }, 1_000);
  }
  useEffect(() => () => clearTimeout(retry.current), []);

  /** Writes a pending valuation now; resolves within FLUSH_WAIT_MS either way. */
  const flush = useCallback(async () => {
    const next = pending.current;
    if (!next) return;
    await Promise.race([
      write(next),
      new Promise((resolve) => setTimeout(resolve, FLUSH_WAIT_MS)),
    ]);
  }, [write]);

  useEffect(() => {
    const hidden = () => {
      if (document.visibilityState === "hidden") void flush();
    };
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("pagehide", hidden);
    return () => {
      document.removeEventListener("visibilitychange", hidden);
      window.removeEventListener("pagehide", hidden);
    };
  }, [flush]);

  const stored =
    session && account
      ? fromSavedValuation(session.vault.lastValuation, account, deployment)
      : undefined;
  const last = (memory?.account === account ? memory : undefined) ?? stored;
  return { last, remember, flush };
}
