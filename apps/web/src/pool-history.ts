import { useSyncExternalStore } from "react";

export interface HistoryNotice {
  /** A relayer's history was refused or replaced by the RPC's. */
  rejected?: string;
  /** The account shows a relayer's history that the RPC keeps no logs to check. */
  unconfirmed?: boolean;
}
let notice: HistoryNotice = {};
const listeners = new Set<() => void>();
export function setHistoryNotice(next: HistoryNotice) {
  const value = { ...notice, ...next };
  if (
    value.rejected === notice.rejected &&
    value.unconfirmed === notice.unconfirmed
  )
    return;
  notice = value;
  for (const listener of listeners) listener();
}
export function useHistoryNotice() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => notice,
    () => notice,
  );
}

const confirmed = new Set<() => void>();
/** The RPC's own logs matched, or replaced, history a relayer served: show a fresh sync. */
export function onHistoryConfirmed(listener: () => void) {
  confirmed.add(listener);
  return () => {
    confirmed.delete(listener);
  };
}
export function historyConfirmed() {
  for (const listener of confirmed) listener();
}
