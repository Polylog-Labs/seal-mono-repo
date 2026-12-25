import { en } from "../../shared/i18n/core";
import { useEffect, useSyncExternalStore } from "react";
import {
  backupState,
  onBackupRecordsChanged,
  recordBackup,
  type BackupDestination,
} from "./account-backup-status";
import { backupKeys, onBackupKeysChanged } from "./account-backup-keys";
import {
  BackupStoreFullError,
  backupLogKey,
  backupRelayers,
  backupTargets,
  fetchAllBackups,
  uploadBackup,
  validBackupLog,
  type BackupLog,
  type BackupLogStore,
} from "./account-backup-relayer";
import {
  deriveBackupKeys,
  BackupTooLargeError,
  MAX_BACKUP_FILE,
  assertBackupFits,
} from "./account-backup-crypto";
import {
  backupFolder,
  folderBackupSupported,
  folderPermission,
  writeFolderBackup,
} from "./account-folder-backup";
import { readAccountStorage, writeAccountStorage } from "./account-storage";
import { exportAccountFile, mergeRecoveredBackups } from "./private-account";
import { restoreCheckDue, restoreChecked } from "./restore-checks";
import { onVaultSaved } from "./storage";
import type { AccountVault, Config, Session } from "./types";

/**
 * Keeps the automatic backups current while an account is unlocked:
 *
 * - relayer: a new copy on a fixed schedule, every 6 to 24 hours at random, whether or not
 *   anything changed (a copy when nothing changed is the cover for one when something did), so
 *   upload times say nothing about the account's activity. Two exceptions go sooner: "Back up
 *   now", and a payment to this account seen for the first time, since until then this device
 *   holds its only copy (once, also for RFQ notes saved before they counted). Uploads skip the
 *   relayers that carried this browser's actions.
 * - folder: rewritten a few seconds after a change (local; nobody else sees its timing).
 *
 * Nothing here interrupts the person: failures retry quietly and show as a
 * status in Settings, and the bell asks for a backup only when none is current.
 */

export type RelayerStatus =
  | { state: "off" }
  | { state: "unavailable"; reason: string }
  | { state: "waiting" | "saving" }
  | {
      state: "saved";
      stored: number;
      missed: number;
      full?: number;
      /** How much of the backup's fixed size the last copy filled, 0 to 1. */
      filled?: number;
    }
  | {
      state: "retrying";
      message: string;
      /** The account no longer fits the backup's fixed size (`BackupTooLargeError`). */
      tooLarge?: true;
    };
export type FolderStatus =
  | { state: "off" }
  | { state: "needs-permission"; name: string }
  | { state: "waiting" | "saving"; name: string }
  | { state: "saved"; name: string }
  | { state: "retrying"; name: string; message: string };
export interface AutoBackupStatus {
  relayer: RelayerStatus;
  folder: FolderStatus;
}

/** From this much of the fixed backup size, Settings and the bell say so. */
export const BACKUP_FULL_WARNING = 0.7;

const OFF: AutoBackupStatus = {
  relayer: { state: "off" },
  folder: { state: "off" },
};
const statuses = new Map<string, AutoBackupStatus>();
const listeners = new Set<() => void>();
function setStatus(session: Session, patch: Partial<AutoBackupStatus>) {
  statuses.set(session.address, {
    ...(statuses.get(session.address) ?? OFF),
    ...patch,
  });
  for (const listener of listeners) listener();
}
/** What automatic backup of `session` is doing now. */
export const autoBackupStatus = (session: Session | null | undefined) =>
  session ? (statuses.get(session.address) ?? OFF) : OFF;
export function useAutoBackupStatus(session: Session | null | undefined) {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => autoBackupStatus(session),
  );
}

const HOUR = 3_600_000;
const MIN_INTERVAL = 6 * HOUR;
const MAX_INTERVAL = 24 * HOUR;
/** When the app opens with a copy overdue: soon, but not at the moment it opened. */
const OVERDUE = [30_000, 300_000] as const;
/** After a payment to this account is first seen. Payments are found within seconds of arriving,
 * so this wait alone keeps the upload from following the payment closely. */
const INCOMING = [10_000, 180_000] as const;
const FOLDER_WAIT = 4_000;
const TICK = 60_000;
const RETRY = [60_000, 300_000, 900_000, 3_600_000];
const between = ([low, high]: readonly [number, number], random: number) =>
  Math.round(low + random * (high - low));
/** The wait until the next scheduled copy: uniform in 6 to 24 hours. */
export const relayerInterval = (random = Math.random()) =>
  between([MIN_INTERVAL, MAX_INTERVAL], random);
const DUE = "seal:backup-due:";
/** Set once a relayer copy was made by a build that counts RFQ notes (`incomingPayments`). */
const RFQ_SAVED = "seal:backup-rfq-notes:";
/** Whether the account holds RFQ notes that an earlier build saved without asking for a copy. */
function rfqNotesUnsaved(session: Session) {
  try {
    return (
      !!session.vault.sealWallet?.notes.some((n) => n.source === "rfq") &&
      !localStorage.getItem(RFQ_SAVED + session.storageKey) &&
      backupState(session, "relayer").kind !== "current"
    );
  } catch {
    return false;
  }
}
function markRfqNotesSaved(session: Session) {
  try {
    localStorage.setItem(RFQ_SAVED + session.storageKey, "1");
  } catch {
    /* Without storage the next unlock asks for another copy. */
  }
}

function readDue(id: string): number | undefined {
  try {
    const value = Number(localStorage.getItem(DUE + id.toLowerCase()));
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}
function writeDue(id: string, at: number) {
  try {
    localStorage.setItem(DUE + id.toLowerCase(), String(Math.round(at)));
  } catch {
    /* Without storage the schedule restarts with the next unlock. */
  }
}
/** This device's slot log, beside the account in IndexedDB: slot numbers and a pending write. */
export function backupLogStore(session: Session): BackupLogStore {
  const key = backupLogKey(session.address);
  return {
    async read() {
      try {
        const value = JSON.parse((await readAccountStorage(key)) ?? "null");
        return validBackupLog(value) ? value : null;
      } catch {
        return null;
      }
    },
    async write(log: BackupLog) {
      await writeAccountStorage(key, JSON.stringify(log));
    },
  };
}

/**
 * Payments others sent this account that only its own copy knows how to spend: notes received
 * from another key (a pending payment, a payment link), direct payments into precommitments it
 * handed out, and RFQ proceeds paid to a `request.rho` precommitment (`source: "rfq"`): every
 * trade's in builds before #369, and now a trade's once its first note has no unused `credit.rho`
 * index left (the SDK's `rfqReceive`). The words rebuild any other trade's note, which isn't saved.
 */
export function incomingPayments(vault: AccountVault): Set<string> {
  const found = new Set<string>();
  for (const note of vault.sealWallet?.notes ?? [])
    found.add(`${note.source}:${note.cm}`);
  return found;
}

interface Engine {
  kick(destination?: BackupDestination, soon?: boolean): void;
}
const engines = new WeakMap<Session, Engine>();
/** Asks the running engine to check again, e.g. after turning a backup on. */
export function kickAutoBackup(
  session: Session | null | undefined,
  destination?: BackupDestination,
  soon = false,
) {
  if (session) engines.get(session)?.kick(destination, soon);
}

let persistAsked: Promise<boolean> | undefined;
const persistListeners = new Set<(granted: boolean) => void>();
/**
 * Asks once that the browser keep this site's storage, so it isn't evicted under pressure. The
 * answer is shown in Settings: a refusal means only the recovery file and backups keep the
 * account safe.
 */
export function askPersistentStorage(): Promise<boolean> {
  persistAsked ??= (async () => {
    try {
      if (await navigator.storage?.persisted?.()) return true;
      return Boolean(await navigator.storage?.persist?.());
    } catch {
      return false;
    }
  })().then((granted) => {
    for (const listener of persistListeners) listener(granted);
    return granted;
  });
  return persistAsked;
}
/** Whether this browser agreed to keep the account's storage. */
export function usePersistentStorage() {
  return useSyncExternalStore(
    (listener) => {
      persistListeners.add(listener);
      return () => persistListeners.delete(listener);
    },
    () => persistGranted,
  );
}
let persistGranted: boolean | undefined;
persistListeners.add((granted) => {
  persistGranted = granted;
});

const errorMessage = (error: unknown) =>
  error instanceof BackupTooLargeError || error instanceof BackupStoreFullError
    ? error.message
    : en("Couldn’t reach the relayer. It will try again shortly.");

const recoveryKey = (session: Session) =>
  `seal:pending-backup-restore:${session.storageKey}`;
export const markBackupRestorePending = (session: Session) =>
  writeAccountStorage(recoveryKey(session), "1");

export function startAutoBackup(
  config: Config,
  session: Session,
  timing: {
    /** The wait until the next scheduled relayer copy. */
    relayer?: () => number;
    /** The wait before an overdue copy, or one after a new incoming payment. */
    soon?: () => number;
    folder?: number;
    /** How often the schedule is checked (timers sleep with the machine). */
    tick?: number;
    store?: BackupLogStore;
  } = {},
) {
  if (!session.vault.access) return () => {};
  const interval = timing.relayer ?? relayerInterval;
  const overdue = timing.soon ?? (() => between(OVERDUE, Math.random()));
  const incoming = timing.soon ?? (() => between(INCOMING, Math.random()));
  const FOLDER_DELAY = timing.folder ?? FOLDER_WAIT;
  const store = timing.store ?? backupLogStore(session);
  void askPersistentStorage();
  let stopped = false;
  const timers: Partial<
    Record<"relayer" | "folder", ReturnType<typeof setTimeout>>
  > = {};
  const busy = { relayer: false, folder: false };
  const failures = { relayer: 0, folder: 0 };
  const outdated = (destination: BackupDestination) =>
    backupState(session, destination).kind !== "current";
  const live = () => !stopped && !session.locked;
  /** When the next relayer copy is due; a retry after a failure waits for `retryAt`. */
  let dueAt =
    readDue(session.address) ??
    // Never uploaded from here: the first copy goes at once. It follows setup, not an action.
    (backupState(session, "relayer").kind === "none"
      ? 0
      : Date.now() + overdue());
  if (dueAt && dueAt <= Date.now()) dueAt = Date.now() + overdue();
  let retryAt = 0;
  let known = incomingPayments(session.vault);

  function schedule(destination: "relayer" | "folder", delay: number) {
    if (timers[destination] || busy[destination] || !live()) return;
    timers[destination] = setTimeout(() => {
      timers[destination] = undefined;
      void (destination === "relayer" ? relayer() : folder());
    }, delay);
  }
  /** Moves the next relayer copy earlier (never later) and waits for it. */
  function due(at: number) {
    if (at < dueAt) {
      dueAt = at;
      clearTimeout(timers.relayer);
      timers.relayer = undefined;
    }
    schedule("relayer", Math.max(0, Math.max(dueAt, retryAt) - Date.now()));
  }
  const tick = setInterval(() => {
    if (live() && !busy.relayer && Date.now() >= Math.max(dueAt, retryAt))
      void relayer();
  }, timing.tick ?? TICK);

  let upload: AbortController | undefined;
  async function relayer() {
    if (!live() || busy.relayer) return;
    if (Date.now() < Math.max(dueAt, retryAt)) return;
    busy.relayer = true;
    upload = new AbortController();
    const { signal } = upload;
    const retry = (error: unknown) => {
      const wait = RETRY[Math.min(failures.relayer++, RETRY.length - 1)];
      retryAt = Date.now() + wait;
      setStatus(session, {
        relayer: {
          state: "retrying",
          message: errorMessage(error),
          ...(error instanceof BackupTooLargeError
            ? { tooLarge: true as const }
            : {}),
        },
      });
      busy.relayer = false;
      if (!(error instanceof BackupTooLargeError)) schedule("relayer", wait);
    };
    try {
      const keys = await backupKeys(session);
      if (signal.aborted || !live()) return;
      if (!keys) return setStatus(session, { relayer: { state: "off" } });
      setStatus(session, { relayer: { state: "saving" } });
      const relayers = await backupRelayers(config);
      if (signal.aborted || !live()) return;
      if (!relayers.length) {
        setStatus(session, {
          relayer: {
            state: "unavailable",
            reason: en("The relayer for this network doesn’t keep backups."),
          },
        });
        return;
      }
      const targets = backupTargets(config, relayers);
      let result;
      let filled = 0;
      // A write signed earlier goes first; then this copy, at once.
      for (let round = 0; round < 2; round++) {
        // The account document, sealed: it must fit the backup's fixed size.
        const { text, digest, headBytes } = await exportAccountFile(session, {
          relayer: true,
        });
        assertBackupFits(new TextEncoder().encode(text).length);
        // How full the fixed-size backup is.
        filled = headBytes! / MAX_BACKUP_FILE;
        if (signal.aborted || !live()) return;
        result = await uploadBackup(keys, text, targets, { store, signal });
        if (signal.aborted || !live()) return;
        if (!result.stale) {
          recordBackup(
            session,
            Date.now(),
            "relayer",
            digest,
            result.stored.length,
          );
          markRfqNotesSaved(session);
          break;
        }
      }
      failures.relayer = 0;
      retryAt = 0;
      dueAt = Date.now() + interval();
      writeDue(session.address, dueAt);
      setStatus(session, {
        relayer: {
          state: "saved",
          stored: result!.stored.length,
          missed: result!.missed.length,
          full: result!.full?.length,
          filled,
        },
      });
    } catch (error) {
      if (!live() || signal.aborted) return;
      retry(error);
      return;
    } finally {
      busy.relayer = false;
      upload = undefined;
      if (signal.aborted && live()) kick("relayer", true);
    }
    due(dueAt);
  }

  async function folder() {
    if (!live()) return;
    const record = folderBackupSupported()
      ? await backupFolder(session.address)
      : null;
    if (!record) return setStatus(session, { folder: { state: "off" } });
    const name = record.name;
    const permission = await folderPermission(record.handle);
    if (permission !== "granted")
      return setStatus(session, {
        folder: { state: "needs-permission", name },
      });
    if (!outdated("folder"))
      return setStatus(session, { folder: { state: "saved", name } });
    busy.folder = true;
    setStatus(session, { folder: { state: "saving", name } });
    try {
      const { text, digest, exportedAt } = await exportAccountFile(session);
      if (!live()) return;
      await writeFolderBackup(
        record.handle,
        session.address,
        record.writer,
        exportedAt,
        text,
        live,
      );
      if (!live()) return;
      failures.folder = 0;
      recordBackup(session, Date.now(), "folder", digest);
      setStatus(session, { folder: { state: "saved", name } });
    } catch {
      if (!live()) return;
      const retry = RETRY[Math.min(failures.folder++, RETRY.length - 1)];
      setStatus(session, {
        folder: {
          state: "retrying",
          name,
          message: en(
            "Couldn’t save to your folder. It will try again shortly.",
          ),
        },
      });
      busy.folder = false;
      schedule("folder", retry);
      return;
    } finally {
      busy.folder = false;
    }
    if (outdated("folder")) schedule("folder", FOLDER_DELAY);
  }

  /** "Back up now" (`soon`), or a change: the relayer copy waits for its schedule. */
  function kick(destination?: BackupDestination, soon = false) {
    if (!live()) return;
    if (destination !== "folder" && soon) {
      retryAt = 0;
      void backupKeys(session).then((keys) => {
        if (!keys) return setStatus(session, { relayer: { state: "off" } });
        if (!timers.relayer && !busy.relayer)
          setStatus(session, { relayer: { state: "waiting" } });
        due(Date.now());
      });
    }
    if (destination !== "relayer") {
      if (soon) {
        clearTimeout(timers.folder);
        timers.folder = undefined;
      }
      schedule("folder", soon ? 0 : FOLDER_DELAY);
    }
  }

  let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  let recoveryFailures = 0;
  async function retryRestore() {
    const open = () => {
      if (!live()) throw new Error("Account closed.");
    };
    try {
      if (!live()) return;
      // The first unlock of this network since a restore on another one: its relayers weren't
      // asked for copies, and its memos are read again even when they hold none.
      const restored = await restoreCheckDue(session);
      if (!restored && (await readAccountStorage(recoveryKey(session))) !== "1")
        return;
      const secret = session.vault.keys.backupSecret;
      const keys = secret && (await deriveBackupKeys(secret));
      if (restored && !keys && live()) {
        await mergeRecoveredBackups(config, session, [], open);
        await restoreChecked(session);
        return;
      }
      if (keys && live()) {
        const relayers = await backupRelayers(config);
        const result = await fetchAllBackups(keys, relayers);
        if (!live()) return;
        if (result.copies.length || restored)
          await mergeRecoveredBackups(
            config,
            session,
            result.copies.map((copy) => copy.text),
            open,
          );
        if (restored) await restoreChecked(session);
        if (relayers.length && !result.unavailable.length && live()) {
          await writeAccountStorage(recoveryKey(session), "0");
          return;
        }
        if (restored) {
          if (!result.unavailable.length) return;
          // The relayers that didn't answer are asked again, as after a restore on this network.
          await markBackupRestorePending(session);
        }
      }
    } catch {
      // Keep the durable marker until the relayers answer and the merge is saved.
    }
    if (live())
      recoveryTimer = setTimeout(
        () => void retryRestore(),
        RETRY[Math.min(recoveryFailures++, RETRY.length - 1)],
      );
  }
  void retryRestore();

  engines.set(session, { kick });
  const stopSaves = onVaultSaved((saved) => {
    if (saved.session !== session) return;
    kick("folder");
    // A payment to this account seen for the first time: this device holds its only copy.
    const now = incomingPayments(session.vault);
    const fresh = [...now].some((payment) => !known.has(payment));
    known = now;
    if (fresh) due(Date.now() + incoming());
  });
  // A password change makes every saved file copy outdated.
  const stopRecords = onBackupRecordsChanged(() => {
    if (outdated("folder")) kick("folder");
  });
  const stopKeys = onBackupKeysChanged((changed) => {
    if (changed !== session) return;
    // Stop a queued or in-progress write when the preference changes. A
    // request already accepted by a relayer cannot be recalled by cancelling.
    clearTimeout(timers.relayer);
    timers.relayer = undefined;
    upload?.abort();
    kick("relayer", true);
  });
  void backupKeys(session).then((keys) => {
    if (!keys || !live()) return;
    setStatus(session, {
      relayer:
        backupState(session, "relayer").kind === "none"
          ? { state: "waiting" }
          : { state: "saved", stored: 0, missed: 0 },
    });
    due(rfqNotesUnsaved(session) ? Date.now() + incoming() : dueAt);
  });
  schedule("folder", 0);
  return () => {
    stopped = true;
    upload?.abort();
    clearTimeout(recoveryTimer);
    clearTimeout(timers.relayer);
    clearTimeout(timers.folder);
    clearInterval(tick);
    stopSaves();
    stopRecords();
    stopKeys();
    engines.delete(session);
  };
}

/** Runs the engine for the open private account. */
export function useAutoBackup(
  config: Config,
  session: Session | null | undefined,
) {
  useEffect(() => {
    if (!session?.vault.access || session.locked) return;
    return startAutoBackup(config, session);
  }, [config, session]);
}
