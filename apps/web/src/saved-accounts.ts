import { en } from "../../shared/i18n/core";
import { useSyncExternalStore } from "react";
import type { SavedAccount } from "./account-profile";

/**
 * The accounts saved on this device and the one open in this tab, for every
 * place that names an account: the switcher, the unlock screen, Settings, the
 * notifications and Transfers. The account access hook publishes both; a
 * rename or a removal shows everywhere at once.
 */
interface Directory {
  accounts: readonly SavedAccount[];
  /** The account open in this tab, if any. */
  open?: string;
}
let directory: Directory = { accounts: [] };
const listeners = new Set<() => void>();
const emit = () => {
  for (const listener of listeners) listener();
};
export function publishAccounts(accounts: readonly SavedAccount[]) {
  directory = { ...directory, accounts };
  emit();
}
export function publishOpenAccount(open: string | undefined) {
  if (directory.open === open) return;
  directory = { ...directory, open };
  emit();
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const read = () => directory;
export function useSavedAccounts() {
  return useSyncExternalStore(subscribe, read, read);
}

/** The account an "Unlock" opens while none is open here: `preferred`, else the newest. */
export function useUnlockTarget(preferred?: string) {
  const { accounts, open } = useSavedAccounts();
  return open ? undefined : headerAccount(accounts, undefined, preferred);
}

/** How an account is named on screen, or undefined if it isn't saved here. */
export const accountLabel = (
  accounts: readonly SavedAccount[],
  id: string | undefined,
) => accounts.find((account) => account.id === id)?.label;

/**
 * The account the overview's header shows: the open one, else the one this
 * device opened last, else the newest.
 */
export function headerAccount(
  accounts: readonly SavedAccount[],
  open?: string,
  preferred?: string,
) {
  return (
    accounts.find((account) => account.id === open) ??
    accounts.find((account) => account.id === preferred) ??
    accounts.reduce<SavedAccount | undefined>(
      (newest, account) =>
        !newest || account.createdAt > newest.createdAt ? account : newest,
      undefined,
    )
  );
}

/**
 * The switcher's rows: every saved account, oldest first, the open one marked.
 */
export function switcherRows(accounts: readonly SavedAccount[], open?: string) {
  return accounts.map((account) => ({ ...account, open: account.id === open }));
}

/**
 * What picking an account in the switcher does: nothing for the open one;
 * wait while the open one is proving or saving; otherwise its unlock.
 */
export function switchStep(
  target: string,
  open: string | undefined,
  canSwitch: boolean,
): "stay" | "busy" | "unlock" {
  if (target === open) return "stay";
  if (open && !canSwitch) return "busy";
  return "unlock";
}

/** Why a switch waits: the open account's work comes first. */
export const switchBusyMessage = (name = en("This account")) =>
  en`${name} is saving or sending something. Switch once it finishes.`;

/**
 * Transfers' "Your accounts": every other account saved here whose address
 * this device knows. The open account is never its own recipient here.
 */
export function otherAccounts(
  accounts: readonly SavedAccount[],
  open?: string,
) {
  return accounts.flatMap((account) =>
    account.id !== open && account.address
      ? [
          {
            id: account.id,
            name: account.label,
            address: account.address,
            avatar: account.avatar,
          },
        ]
      : [],
  );
}
