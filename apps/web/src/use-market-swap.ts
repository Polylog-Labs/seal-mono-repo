import { useEffect, useRef } from "react";
import {
  marketSwapPhase,
  readMarketSwap,
  setMarketSwap,
  updateMarketSwap,
  useMarketSwap,
  withSwapFill,
  withSwapListing,
  withSwapStatus,
  type MarketSwap,
  type MarketSwapStatus,
} from "./market-swap";

/** How often a running swap's fill is looked for: the intent adapter's events, by its address. */
export const MARKET_SWAP_POLL_MS = 4_000;
/** A fill seen on chain is read into the balance by a sync, retried this often until it is. */
const FILL_SYNC_MS = 6_000;

/**
 * Whether a read of the adapter's events can still move the swap on: it is open before its
 * expiry, or filled and not yet in the balance. A note seen spent before its fill was (`withdrawn`)
 * is read again until the expiry: a sync can see the fill's spend a moment before the fill event.
 */
function fillable(swap: MarketSwap, now: number) {
  const phase = marketSwapPhase(swap, now);
  return (
    phase === "auction" ||
    phase === "waiting" ||
    phase === "filled" ||
    (phase === "closed" &&
      swap.status === "withdrawn" &&
      now <= Number(swap.terms.expiresAt) * 1000)
  );
}

/** Poll the wallet for the order spend and its matching credit, and track the relayer's public listing. */
export function useMarketSwapFeed<
  Row extends {
    id: string;
    status: string;
    fill?: { transactionHash: string; credit: bigint };
  },
>({
  wallet,
  rows,
  setRows,
  book,
  idle,
  sync,
}: {
  wallet: { intents(): Promise<Row[]> } | undefined;
  rows: readonly Row[];
  setRows: (rows: Row[]) => void;
  /** The relayer's order book: the ids it listed at its last read, or why there are none. */
  book: {
    status: "off" | "loading" | "ready" | "error";
    listed?: ReadonlySet<string>;
  };
  /** Nothing else is using the account just now. */
  idle: () => boolean;
  /** Syncs the account and its rows; resolves when done. */
  sync: () => Promise<unknown> | undefined;
}) {
  const swap = useMarketSwap();
  const id = swap?.id;
  const setRowsRef = useRef(setRows);
  setRowsRef.current = setRows;
  const idleRef = useRef(idle);
  idleRef.current = idle;
  const syncRef = useRef(sync);
  syncRef.current = sync;

  // Locked, or another account opened: its swap is no longer followed here.
  useEffect(() => {
    if (!wallet) setMarketSwap(undefined);
  }, [wallet]);

  // The account's own reading of the intent: open, filled, expired…
  useEffect(() => {
    if (!id) return;
    const row = rows.find((item) => item.id.toLowerCase() === id.toLowerCase());
    if (row)
      updateMarketSwap(id, (current) =>
        row.fill
          ? withSwapFill(withSwapStatus(current, "filled"), {
              transactionHash: row.fill.transactionHash,
              received: row.fill.credit,
            })
          : withSwapStatus(current, row.status as MarketSwapStatus),
      );
  }, [rows, id]);

  // The relayer's order book, at each of its reads.
  useEffect(() => {
    if (!id) return;
    if (book.status === "ready" && book.listed)
      updateMarketSwap(id, (current) =>
        withSwapListing(current, { listed: book.listed! }),
      );
    else if (book.status === "error")
      updateMarketSwap(id, (current) =>
        withSwapListing(current, { failed: true }),
      );
  }, [book.status, book.listed, id]);

  // While it can still fill, look for the fill; once filled, sync until the balance has it.
  const watching = swap !== undefined && fillable(swap, Date.now());
  useEffect(() => {
    if (!wallet || !id || !watching) return;
    let active = true;
    let reading = false;
    let syncedAt = 0;
    const tick = () => {
      const current = readMarketSwap();
      if (!current || current.id !== id || reading || !idleRef.current())
        return;
      const now = Date.now();
      if (marketSwapPhase(current, now) === "filled") {
        if (now - syncedAt < FILL_SYNC_MS) return;
        syncedAt = now;
        reading = true;
        void Promise.resolve(syncRef.current())
          .catch(() => {})
          .finally(() => {
            reading = false;
          });
        return;
      }
      if (!fillable(current, now)) return;
      reading = true;
      void wallet
        .intents()
        .then((next) => {
          if (active) setRowsRef.current(next);
        })
        .catch(() => {})
        .finally(() => {
          reading = false;
        });
    };
    const timer = setInterval(tick, MARKET_SWAP_POLL_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [wallet, id, watching]);
}
