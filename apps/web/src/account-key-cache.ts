import type { RootKeys } from "./account-root";
import type { AccountVault } from "./types";

interface AccountKeyCache {
  root?: Promise<RootKeys>;
}

let active: { vault: AccountVault; cache: AccountKeyCache } | undefined;

/** Cache derivations only for the vault the UI currently holds open. */
export function scopeAccountKeyCache(vault?: AccountVault) {
  if (active?.vault === vault) return;
  if (active) {
    // Pending derivations still have their cleanup callbacks. Release the other entries now.
    active.cache.root = undefined;
  }
  active = vault ? { vault, cache: {} } : undefined;
}

export function accountKeyCache(vault: Pick<AccountVault, "keys">) {
  return active?.vault === vault ? active.cache : undefined;
}
