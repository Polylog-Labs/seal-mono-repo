import { appShell } from "./platform/shell";
import { readAccountStorage, writeAccountStorage } from "./account-storage";
import { deriveBackupKeys, type BackupKeys } from "./account-backup-crypto";
import type { Session } from "./types";

/**
 * Relayer backup keys derive from the recovery words (`seal.root|backup`, docs/protocol/KEYS.md):
 * any device that has the words finds the backup slot and opens it, and nothing else can. An
 * installed app keeps local encrypted copies without sending them to a relayer
 * until the person enables remote backup for this account on this device.
 */
const RECORD = "seal:backup-choice:";
const recordKey = (id: string) => `${RECORD}${id.toLowerCase()}`;

interface ChoiceRecord {
  format: "seal-backup-choice";
  version: 1;
  enabled: boolean;
}
const cache = new WeakMap<Session, Promise<BackupKeys | null>>();
const listeners = new Set<(session: Session) => void>();
/** Called when automatic backup is turned on or off for a session. */
export function onBackupKeysChanged(listener: (session: Session) => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

async function readRecord(id: string): Promise<ChoiceRecord | null> {
  try {
    const stored = await readAccountStorage(recordKey(id));
    const value = stored ? (JSON.parse(stored) as ChoiceRecord) : null;
    return value?.format === "seal-backup-choice" &&
      value.version === 1 &&
      typeof value.enabled === "boolean"
      ? value
      : null;
  } catch {
    return null;
  }
}
async function writeChoice(session: Session, enabled: boolean) {
  const record: ChoiceRecord = {
    format: "seal-backup-choice",
    version: 1,
    enabled,
  };
  await writeAccountStorage(recordKey(session.address), JSON.stringify(record));
  cache.delete(session);
  for (const listener of listeners) listener(session);
}

export type BackupChoice = "on" | "off" | "unset";
/** Whether this device writes relayer backups for the account. */
export async function backupChoice(session: Session): Promise<BackupChoice> {
  if (!session.vault.keys.backupSecret) return "off";
  const record = await readRecord(session.address);
  if (record) return record.enabled ? "on" : "off";
  return appShell ? "unset" : "on";
}

/** Turns automatic backup on here. */
export async function enableAutoBackup(session: Session) {
  if (!session.vault.access || !session.vault.keys.backupSecret) return false;
  await writeChoice(session, true);
  return true;
}
/** Turns automatic backup off here. Copies on relayers stay. */
export async function forgetBackupSecret(session: Session) {
  await writeChoice(session, false);
}

/** The backup keys for an unlocked account, or null when backup is off here. */
export function backupKeys(session: Session): Promise<BackupKeys | null> {
  let keys = cache.get(session);
  if (!keys) {
    keys = (async () => {
      const secret = session.vault.keys.backupSecret;
      if (!secret || (await backupChoice(session)) !== "on") return null;
      return deriveBackupKeys(secret);
    })();
    cache.set(session, keys);
  }
  return keys;
}
