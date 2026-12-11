/**
 * Where each wallet of an account keeps its state in the vault. Each is a slot with a version: the
 * session's `accountEpoch`, which a merge into the vault moves (`replaceVault`), and the count of
 * saves to the slot since.
 *
 * A wallet's save replaces its slot while the slot is still at the version the wallet last wrote
 * and holds nothing it didn't write. Otherwise something else wrote the slot in between: a restore
 * that merged a backup in, or another wallet of the same owner (one built before that restore, or
 * a second one built when the account was opened again). The save is then a three-way merge
 * against the wallet's own last save: what it saw and changed or removed is as it says now, and
 * what it never saw is kept. So a wallet never deletes what another writer added, and its own
 * removals (a cancelled action, an imported announcement) are still saved.
 *
 * `sealWalletStorage` is the hash-based pool's (`@seal-pool/sdk/stark`'s `PositionWallet`): pass its
 * `words`, `state` and `save` to the wallet's options. The state is what the words can't rebuild
 * (docs/protocol/ACCOUNT_STATE.md); the pool's history is kept apart, never in the vault.
 */
import {
  emptyPositionWalletState,
  type PositionWalletState,
} from "@seal-pool/sdk/stark";
import { rebasePoolState } from "./account-document";
import {
  assertUnlocked,
  saveVault,
  setAsideSessionPool,
  vaultWords,
} from "./storage";
import type { Session } from "./types";

/** Saves to each slot of a session, by slot. */
const saves = new WeakMap<Session, Map<string, number>>();
const version = (session: Session, slot: string) =>
  `${session.accountEpoch}:${saves.get(session)?.get(slot) ?? 0}`;

export interface WalletStorage<T> {
  /** A copy of the slot's state when the wallet was built: the wallet's own. */
  state?: T;
  /** Durably saves the state, inside the encrypted vault, before resolving. */
  save: (state: T) => Promise<void>;
}

/** A wallet's handle on its slot: `slot` names it within the session. */
export function walletStorage<T>(
  session: Session,
  slot: string,
  read: () => T | undefined,
  write: (state: T) => void,
  rebase: (current: T | undefined, base: T | undefined, next: T) => T,
): WalletStorage<T> {
  let seen = version(session, slot);
  // The wallet edits its state in place, and the slot's state is only ever replaced: none of the
  // three is the same object as another, so no wallet's edits show up in another's base.
  const saved = read();
  const state = saved && structuredClone(saved);
  /** The wallet's state as it last saved it, or as it was built: what it has seen. */
  let base: T | undefined = saved && structuredClone(saved);
  /** Whether the slot holds what this wallet saved and nothing else. */
  let alone = true;
  return {
    state,
    save: async (next) => {
      assertUnlocked(session);
      if (version(session, slot) !== seen) alone = false;
      write(alone ? next : rebase(read(), base, next));
      base = structuredClone(next);
      const counts = saves.get(session) ?? new Map<string, number>();
      saves.set(session, counts.set(slot, (counts.get(slot) ?? 0) + 1));
      seen = version(session, slot);
      await saveVault(session);
    },
  };
}

export interface SealWalletStorage extends WalletStorage<PositionWalletState> {
  /** The account's 24 recovery words, for the wallet's `words`. */
  words: string;
  /** The state the wallet starts from: the saved one, or an empty one for this pool. */
  state: PositionWalletState;
}

/**
 * The hash-based pool's wallet state of the open account, for `new PositionWallet({ ...options,
 * words, state, save })`. A saved state of another pool (the deployment's pool was deployed again,
 * as a fork's restart does) goes to the account's registry, kept for an export, and this pool
 * opens with an empty state that the words and the chain rebuild (`setAsideSessionPool`).
 */
export async function sealWalletStorage(
  session: Session,
  pool: { chainId: bigint | number | string; pool: string },
): Promise<SealWalletStorage> {
  await setAsideSessionPool(session, pool);
  const storage = walletStorage<PositionWalletState>(
    session,
    "seal",
    () => session.vault.sealWallet,
    (state) => {
      session.vault.sealWallet = state;
    },
    rebasePoolState,
  );
  return {
    ...storage,
    words: vaultWords(session.vault),
    state:
      storage.state ??
      emptyPositionWalletState(BigInt(pool.chainId), pool.pool),
  };
}
