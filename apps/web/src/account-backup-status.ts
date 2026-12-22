import { currentLocale, t } from "../../shared/i18n/core";
import { useEffect, useState } from "react";
import { onVaultSaved } from "./storage";
import { accountDigest, encode, type Json } from "./account-codec";
import { compactPoolState } from "./account-compaction";
import { encodePoolState, holdsRecords } from "./account-document";
import type { AccountVault, Session } from "./types";

/**
 * Device-local bookkeeping for each backup: when it was last saved and which
 * account history it captured. A flag records a single upload destination.
 * These reminders stay on this device. A downloaded file, the automatic
 * relayer backup and the folder copy are tracked separately.
 */
const BACKUP = "seal:backup-record:";
export type BackupDestination = "file" | "relayer" | "folder";
const DESTINATIONS: BackupDestination[] = ["file", "relayer", "folder"];
const recordKey = (id: string, destination: BackupDestination) =>
  destination === "file" ? BACKUP + id : `${BACKUP}${destination}:${id}`;
const changeListeners = new Set<() => void>();
/** Called when any backup record changes, from this tab. */
export function onBackupRecordsChanged(listener: () => void) {
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
  };
}
const changed = () => {
  for (const listener of changeListeners) listener();
};
const CHECK = "seal:password-check:v2:";
export const PASSWORD_CHECK_DAYS = 30;
const DAY = 86_400_000;

interface BackupRecord {
  savedAt: number;
  /** Only the last completed upload can establish this. No endpoint names. */
  singleDestination?: true;
  /** Digest of what a restore needs, per network copy, as captured in the file. */
  heads: Record<string, string>;
}
export type BackupState =
  | { kind: "none" }
  | { kind: "current" | "outdated"; savedAt: number; singleDestination?: true };

function read(
  id: string,
  destination: BackupDestination = "file",
): BackupRecord | null {
  try {
    const value = JSON.parse(
      localStorage.getItem(recordKey(id, destination)) || "null",
    );
    return value && Number.isSafeInteger(value.savedAt) && value.heads
      ? value
      : null;
  } catch {
    return null;
  }
}
function write(
  id: string,
  record: BackupRecord,
  destination: BackupDestination = "file",
) {
  try {
    localStorage.setItem(recordKey(id, destination), JSON.stringify(record));
  } catch {
    /* The reminder is a convenience; the account itself is unaffected. */
  }
  changed();
}

/**
 * What a restore needs and the words and the chain can't give back: the pool state's records
 * (account-document.ts), contacts and Ethereum wallets. The memo scan position comes back
 * from the chain. Final in-flight records only describe what happened.
 *
 * Taken of the state with everything a save ever leaves out already gone (account-compaction.ts,
 * however old it must be), so neither a reopened account nor a record that ages makes a backup look
 * out of date.
 */
export function recoveryDigest(vault: AccountVault) {
  return digestOf(
    vault,
    vault.sealWallet && compactPoolState(vault.sealWallet, Infinity),
  );
}
/** The digest builds before the compaction recorded: of the state as the open account holds it. */
export const readLegacyRecoveryDigest = (vault: AccountVault) =>
  digestOf(vault, vault.sealWallet);

function digestOf(vault: AccountVault, pool: AccountVault["sealWallet"]) {
  const material: Record<string, Json> = {};
  if (holdsRecords(pool)) {
    const {
      memosScanned: _scan,
      inFlight,
      ...state
    } = encodePoolState(pool!) as Record<string, Json>;
    material.state = {
      ...state,
      inFlight: (inFlight as { state: string }[]).filter(
        (r) => !["mined", "expired", "replaced"].includes(r.state),
      ) as Json,
    };
  }
  if (vault.contacts?.length) material.contacts = encode(vault.contacts);
  // Include removals so a restore can merge them with older copies.
  if (vault.ethereumWallets?.length)
    material.ethereumWallets = encode(vault.ethereumWallets);
  return accountDigest(material);
}
const NOTHING = accountDigest({});
/** The account holds something a restore from the words alone could miss. */
export const hasRecoveryContent = (vault: AccountVault) =>
  recoveryDigest(vault) !== NOTHING;

/**
 * `digest` is what the saved copy captured, taken before it was made, so a
 * change made while saving still shows as outdated.
 */
export function recordBackup(
  session: Session,
  savedAt = Date.now(),
  destination: BackupDestination = "file",
  digest = recoveryDigest(session.vault),
  stored?: number,
) {
  write(
    session.address,
    {
      savedAt,
      heads: { [session.storageKey]: digest },
      ...(destination === "relayer" && stored === 1
        ? { singleDestination: true }
        : {}),
    },
    destination,
  );
}
/** Forgets an automatic backup's record, e.g. when it is turned off. */
export function forgetBackupRecord(id: string, destination: BackupDestination) {
  try {
    localStorage.removeItem(recordKey(id, destination));
  } catch {
    /* As above. */
  }
  changed();
}

/**
 * Records an earlier build's backup under today's digest while the vault still matches it: once
 * saved again, compacted, it no longer would. Tells no listener, since this runs in a render.
 */
function upgradeHead(
  session: Session,
  destination: BackupDestination,
  record: BackupRecord,
  digest: string,
) {
  try {
    localStorage.setItem(
      recordKey(session.address, destination),
      JSON.stringify({
        ...record,
        heads: { ...record.heads, [session.storageKey]: digest },
      }),
    );
  } catch {
    /* As above. */
  }
}

export function backupState(
  session: Session | null | undefined,
  destination: BackupDestination = "file",
): BackupState {
  if (!session?.vault.access) return { kind: "none" };
  const record = read(session.address, destination);
  if (!record) return { kind: "none" };
  const current = recoveryDigest(session.vault);
  let captured = record.heads[session.storageKey];
  if (
    captured &&
    captured !== current &&
    captured === readLegacyRecoveryDigest(session.vault)
  ) {
    captured = current;
    upgradeHead(session, destination, record, current);
  }
  // A network copy with nothing in it holds nothing the file lacks.
  return {
    kind:
      current === captured || (!captured && current === NOTHING)
        ? "current"
        : "outdated",
    savedAt: record.savedAt,
    ...(destination === "relayer" && record.singleDestination === true
      ? { singleDestination: true }
      : {}),
  };
}

/** True when any backup (file, relayer or folder) holds the account as it is now. */
export function backupCurrent(session: Session | null | undefined) {
  return DESTINATIONS.some(
    (destination) => backupState(session, destination).kind === "current",
  );
}

/** Re-evaluated after every committed save, and each minute for the age. */
export function useBackupState(session: Session | null | undefined) {
  const [, render] = useState(0);
  useEffect(() => {
    if (!session) return;
    const stop = onVaultSaved((saved) => {
      if (saved.session === session) render((n) => n + 1);
    });
    const stopRecords = onBackupRecordsChanged(() => render((n) => n + 1));
    const timer = setInterval(() => render((n) => n + 1), 60_000);
    return () => {
      stop();
      stopRecords();
      clearInterval(timer);
    };
  }, [session]);
  return {
    state: backupState(session),
    relayer: backupState(session, "relayer"),
    folder: backupState(session, "folder"),
    current: backupCurrent(session),
    refresh: () => render((n) => n + 1),
  };
}

export function backupAge(savedAt: number, now = Date.now()) {
  const minutes = Math.max(0, Math.round((now - savedAt) / 60_000));
  const format = new Intl.RelativeTimeFormat(currentLocale(), {
    numeric: "auto",
  });
  if (minutes < 1) return t("just now");
  if (minutes < 60) return format.format(-minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (hours < 24) return format.format(-hours, "hour");
  const days = Math.round(hours / 24);
  if (days < 60) return format.format(-days, "day");
  return format.format(-Math.round(days / 30), "month");
}

interface CheckRecord {
  checkedAt: number;
  snoozedUntil?: number;
}
function readCheck(id: string): CheckRecord | null {
  try {
    const value = JSON.parse(localStorage.getItem(CHECK + id) || "null");
    return value && Number.isSafeInteger(value.checkedAt) ? value : null;
  } catch {
    return null;
  }
}
/** Typing the password anywhere (unlock, setup, restore) counts as a check. */
export function recordPasswordCheck(id: string, at = Date.now()) {
  try {
    localStorage.setItem(CHECK + id, JSON.stringify({ checkedAt: at }));
  } catch {
    /* Without storage the reminder may simply come sooner. */
  }
}
export function snoozePasswordCheck(id: string, days = 3, now = Date.now()) {
  const record = readCheck(id) ?? { checkedAt: now };
  try {
    localStorage.setItem(
      CHECK + id,
      JSON.stringify({ ...record, snoozedUntil: now + days * DAY }),
    );
  } catch {
    /* As above. */
  }
}
export function passwordCheckDue(id: string, now = Date.now()) {
  const record = readCheck(id);
  if (!record) return false;
  if (record.snoozedUntil && now < record.snoozedUntil) return false;
  return now - record.checkedAt >= PASSWORD_CHECK_DAYS * DAY;
}
