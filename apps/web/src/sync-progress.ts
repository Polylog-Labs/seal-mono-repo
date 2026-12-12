import type { Config } from "./types";

export interface SyncProgress {
  phase:
    | "idle"
    | "head"
    | "blocks"
    | "recovery"
    | "delivery"
    | "reconcile"
    | "saving"
    | "ready"
    | "incomplete"
    | "error";
  currentBlock?: number;
  headObservedAt?: number;
  targetBlock?: number;
  scannedThrough?: number;
  lastSyncedBlock?: number;
  startedAt?: number;
  error?: string;
  failedPhase?: SyncProgress["phase"];
  /** Optional delivery fallback is independent of account/chain synchronization. */
  automaticDelivery?: "available" | "file";
  updatedAt: number;
}

/** What the transfer screens read from an account's synchronization. */
export interface TransferSyncSource {
  config: Config;
  syncProgress: SyncProgressStore;
}

/** Device-local progress; never appended to private account history. */
export class SyncProgressStore {
  private value: SyncProgress = { phase: "idle", updatedAt: Date.now() };
  private listeners = new Set<() => void>();
  getSnapshot = () => this.value;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  update(change: Partial<SyncProgress>) {
    this.value = { ...this.value, ...change, updatedAt: Date.now() };
    for (const listener of this.listeners) listener();
  }
  clear() {
    this.listeners.clear();
  }
}
