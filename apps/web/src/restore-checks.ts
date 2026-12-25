/**
 * A restore asks only the open network's relayers for the account's backup copies
 * (RestoreAccountFlow), and reads only that network's memos again. Every other network the account
 * is opened on afterwards does both on its first unlock here (`startAutoBackup`). Kept per account
 * on this device: the deployments (by storage key) done since the account's last restore.
 */
import { readAccountStorage, writeAccountStorage } from "./account-storage";
import type { Session } from "./types";

const checksKey = (address: string) =>
  `seal:restore-checks:v1:${address.toLowerCase()}`;

function parse(stored: string | null) {
  if (stored === null) return undefined;
  try {
    const keys: unknown = JSON.parse(stored);
    return Array.isArray(keys) &&
      keys.every((key): key is string => typeof key === "string")
      ? keys
      : undefined;
  } catch {
    return undefined;
  }
}

/** A restore on `session`'s deployment: every other deployment is still to check. */
export const markRestored = (session: Session) =>
  writeAccountStorage(
    checksKey(session.address),
    JSON.stringify([session.storageKey]),
  );

/** Whether `session`'s deployment is still to check since the account's last restore here. */
export async function restoreCheckDue(session: Session) {
  const done = parse(await readAccountStorage(checksKey(session.address)));
  return done !== undefined && !done.includes(session.storageKey);
}

/** `session`'s deployment has asked its relayers and read its memos again. */
export async function restoreChecked(session: Session) {
  const key = checksKey(session.address);
  const done = parse(await readAccountStorage(key));
  if (done && !done.includes(session.storageKey))
    await writeAccountStorage(
      key,
      JSON.stringify([...done, session.storageKey]),
    );
}
