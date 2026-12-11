import type { AccountVault } from "./types";

/**
 * A private account's access must name the account its keys derive: its id is the one its words
 * give (`accountIdOf`, account-root.ts), held in the open vault's keys.
 */
export function validateAccountAccess(vault: AccountVault) {
  const access = vault.access;
  if (access === undefined) return;
  if (
    access.kind !== "private" ||
    !/^0x[\da-f]{40}$/.test(access.id) ||
    access.id !== vault.keys.accountId ||
    typeof access.name !== "string" ||
    !access.name.trim() ||
    access.name.length > 64
  )
    throw new Error("Invalid private account identity");
}
